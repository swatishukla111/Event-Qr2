export interface PassBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PassTextBox extends PassBox {
  fontSize: number;
  color: string;
  align: 'left' | 'center' | 'right';
}

export interface PassLayout {
  qrBox: PassBox;
  nameBox: PassTextBox;
  passIdBox: PassTextBox;
}

export type TemplateBodyVars = 'none' | 'guest_name' | 'guest_name_and_note';

export type PersonalInviteHeaderMode =
  | 'invite_image'
  | 'custom_upload'
  | 'guest_qr_pass'
  | 'custom_url'
  | 'no_image';

export type SendKind =
  | 'invite'
  | 'invite_personal'
  | 'pass'
  | 'reminder'
  | 'reminder_1'
  | 'reminder_2'
  | 'reminder_3'
  | 'reminder_4'
  | 'checkin_msg'
  | 'thankyou';

export interface GuestDeliverySummary {
  kind: string;
  status: string;
  errorCode: string;
  errorDetail: string;
  rawResponse: string;
  updatedIst: string;
}

export interface EventItem {
  id: number;
  slug: string;
  name: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venueName: string;
  venueAddress: string;
  status: 'draft' | 'live' | 'closed';
  staffPin: string;
  passPrefix: string;
  inviteImageUrl: string;
  hasUploadedInviteImage: boolean;
  hasUploadedPersonalInviteImage: boolean;
  personalInviteImageUrl?: string;
  hasUploadedArtwork: boolean;
  passLayout: PassLayout;
  templateInvite: string;
  templateInviteBodyVars: TemplateBodyVars;
  templateInvitePersonal?: string;
  templateInvitePersonalBodyVars?: TemplateBodyVars;
  templatePass: string;
  templatePassBodyVars: TemplateBodyVars;
  templateReminder: string;
  templateReminderBodyVars: TemplateBodyVars;
  templateReminder2: string;
  templateReminder2BodyVars: TemplateBodyVars;
  templateReminder3: string;
  templateReminder3BodyVars: TemplateBodyVars;
  templateCheckin: string;
  templateCheckinBodyVars: TemplateBodyVars;
  sendOnCheckin: boolean;
  templateThankyou: string;
  templateThankyouBodyVars: TemplateBodyVars;
  templateLanguage: string;
  dailyCap: number | null;
  sendRateMs: number;
  sendConcurrency: number;
  qrOnYes: boolean;
  practiceMode: boolean;
  yesPhrases: string[];
  noPhrases: string[];
  sheetId: string;
  sheetName: string;
  sheetTab: string;
  sheetAutoSync: boolean;
  sheetLastSyncAt: string | null;
  sheetLastSyncIst: string;
  sheetLastError: string;
  sheetPermissionLost: boolean;
  sheetStatus?: EventSheetStatus;
  appsScriptUrl: string;
  bridgeToken: string;
  createdAt: string;
  updatedAt: string;
}

export interface EventSheetStatus {
  connected: boolean;
  viaOAuth?: boolean;
  viaAppsScript?: boolean;
  sessionTokenActive?: boolean;
  sheetName: string;
  sheetId: string;
  sheetTab: string;
  autoSync?: boolean;
  permissionLost: boolean;
  pendingCount: number;
  oldestPendingAt?: string | null;
  lastWrittenAt: string | null;
  lastWrittenIst: string;
  lastError: string;
  staleOver5Min?: boolean;
  waitingOver5Min: boolean;
  permanentAccountEmail?: string;
  permanentAccessActive?: boolean;
  permanentAccessError?: string;
}

export interface CloudBackupStatus {
  lastDirtyAt: string | null;
  lastSavedAt: string | null;
  lastSavedIst: string;
  lastSaveError: string;
  unsavedChangesCount: number;
  hasUnsavedChanges: boolean;
  staleOver5Min: boolean;
}

export interface AllowlistMember {
  email: string;
  role: 'owner' | 'organiser' | 'viewer';
  addedBy?: string;
  createdAt?: string;
}

export interface NeedsAttentionReplyItem {
  id: number;
  phone: string;
  phoneLast10: string;
  replyText: string;
  intent: 'yes' | 'no' | '';
  reason: 'unmatched' | 'ambiguous_live' | string;
  matchingEvents: Array<{
    eventId: number;
    eventName: string;
    guestId: number;
    guestName: string;
    passId: string;
  }>;
  receivedAt: string;
  receivedIst: string;
}

export interface GuestItem {
  id: number;
  eventId: number;
  name: string;
  phone: string;
  passId: string;
  rsvp: '' | 'yes' | 'no';
  rsvpAt: string | null;
  rsvpIst: string;
  inviteStatus: string;
  inviteAt: string | null;
  inviteIst: string;
  passStatus: string;
  passAt: string | null;
  passIst: string;
  reminderStatus: string;
  reminderAt: string | null;
  reminderIst: string;
  reminderCount: number;
  reminder1At: string | null;
  reminder1Ist: string;
  reminder2At: string | null;
  reminder2Ist: string;
  reminder3At: string | null;
  reminder3Ist: string;
  reminder4At?: string | null;
  reminder4Ist?: string;
  checkinMsgStatus: string;
  checkinMsgAt: string | null;
  checkinMsgIst: string;
  thankyouStatus: string;
  thankyouAt: string | null;
  thankyouIst: string;
  checkedInAt: string | null;
  checkedInIst: string;
  checkedInBy: string;
  remarks: string;
  lastError: string;
  lastResult: string;
  inviteError?: string;
  passError?: string;
  reminderError?: string;
  checkinMsgError?: string;
  thankyouError?: string;
  latestDelivery?: GuestDeliverySummary | null;
}

export interface GuestCounts {
  total: number;
  inviteSent: number;
  inviteDelivered: number;
  inviteFailed: number;
  inviteUnreceived: number;
  saidYes: number;
  saidNo: number;
  noAnswer: number;
  qrSent: number;
  qrDelivered: number;
  qrFailed: number;
  qrUnreceived: number;
  reminder1Sent: number;
  reminder2Sent: number;
  reminder3Sent: number;
  reminder1Unreceived: number;
  reminder2Unreceived: number;
  reminder3Unreceived: number;
  checkedIn: number;
  checkinMsgSent: number;
  thankyouSent: number;
  checkedInLast15m: number;
  checkedInLast60m: number;
}

export interface AnalyticsSummary {
  counts: GuestCounts;
  hourlyCheckins: Array<{ hourIst: string; count: number }>;
  gateBreakdown: Array<{ staffName: string; count: number }>;
  recentCheckins: Array<{
    id: number;
    name: string;
    passId: string;
    checkedInIst: string;
    checkedInBy: string;
  }>;
  batchActivity: {
    runningBatches: number;
    sentToday: number;
  };
}

export interface PaginationInfo {
  page: number;
  pageSize: number;
  totalFiltered: number;
  totalPages: number;
}

export interface SendBatchItem {
  id: number;
  kind:
    | 'invite'
    | 'invite_personal'
    | 'pass'
    | 'reminder'
    | 'reminder_1'
    | 'reminder_2'
    | 'reminder_3'
    | 'reminder_4'
    | 'checkin_msg'
    | 'thankyou';
  status: 'running' | 'stopped' | 'paused_cap' | 'completed';
  totalCount: number;
  processedCount: number;
  sentCount: number;
  failedCount: number;
  deferredCount: number;
  startedBy?: string;
  createdAt?: string;
  createdIst: string;
  recentFailures?: Array<{
    guestName: string;
    phone: string;
    error: string;
    updatedIst: string;
  }>;
}

export interface RejectedImportItem {
  id: number;
  rawName: string;
  rawPhone: string;
  reason: string;
  createdIst: string;
}

export interface AppUrlWarning {
  unsafe: boolean;
  reason: string;
  resolvedAppUrl: string;
}

export interface WebhookCallItem {
  id: number;
  createdIst: string;
  senderLast4: string;
  replyText: string;
  matchedGuest: string;
  actionTaken: string;
  status: string;
}

export interface WebhookStatusSummary {
  lastCallIst: string;
  countToday: number;
  totalCalls: number;
  calls: WebhookCallItem[];
}

export interface OrganiserInfo {
  email: string;
  role: 'owner' | 'organiser' | 'viewer' | string;
  webhookUrl: string;
  publicBaseUrl: string;
  appUrlWarning: AppUrlWarning;
  tubelightConfigured: boolean;
  tubelightSource: 'env' | 'settings' | 'none';
  tubelightUsername: string;
  hasEvents: boolean;
  totalGuests?: number;
  isPristineDefault?: boolean;
  needsCloudRestore?: boolean;
  missingSecrets?: string[];
  cloudBackupStatus?: CloudBackupStatus;
  secretsConfiguredInEnv: {
    tubelight: boolean;
    passIdSecret: boolean;
    webhookToken: boolean;
  };
}
