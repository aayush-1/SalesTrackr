export const stages = [
  'new_lead', 'follow_up', 'order_received',
  'dispatched', 'delivered', 'closed',
] as const;
export type Stage = typeof stages[number];
export const labels: Record<Stage, string> = {
  new_lead: 'New lead', follow_up: 'Follow-up',
  order_received: 'Order in hand', dispatched: 'Dispatched', delivered: 'Delivered', closed: 'Closed',
};
export type Kind = 'account' | 'contact' | 'record' | 'model' | 'sent_part' | 'engineer' | 'service_record' | 'service_attachment' | 'service_plan';
export interface MachineModel { name: string }
export interface AccountMachine { id: string; name: string; modelId: string; serialNumber?: string; manufacturingYear?: number | null }
export interface SalePart { id: string; productId: string; machineId: string | null; quantity?: number | null }
export interface Account { name: string; address: string; city?: string; state?: string; country?: string; taxReference: string; notes: string; machines?: AccountMachine[] }
export interface SentPart {
  accountId: string; accountName: string; productId: string; productName: string; productPartNumber: string;
  machineId: string | null; machineName: string; machineModelId: string | null; machineModelName: string;
  serialNumber: string; manufacturingYear: number | null; sentOn: string;
  source: 'sale' | 'manual'; sourceRecordId: string | null; sourceLineId: string | null; active: boolean;
  quantity?: number | null;
}
export interface AccountMatches extends Meta {
  name: string; total: number; exactCount: number;
  items: { revision: Revision<Account>; match: 'exact' | 'similar'; conflicted: boolean }[];
}
export interface Contact { accountId: string; name: string; email: string; phone: string; designation: string; spicPercentage?: number | null }
export interface SpicTerms { contactId: string; contactName: string; contactPhone?: string; percentage: number; paid: boolean; paidOn: string | null }
export interface SalesRecord {
  parts?: SalePart[];
  partsPublished?: boolean;
  accountId: string;
  contactId: string | null;
  productNotes: string;
  notes: string;
  quotationReference: string;
  workflowVersion?: 1 | 2 | 3;
  stageDates: Partial<Record<Stage | 'quotation_pending' | 'quotation_sent', string>>;
  discarded?: boolean;
  discardNote?: string;
  discardedOn?: string | null;
  paymentReceived: boolean;
  paymentReceivedOn: string | null;
  paymentNote: string;
  spicChecked?: boolean;
  spic?: SpicTerms | null;
  spics?: SpicTerms[];
  feedbackReceived?: boolean;
  feedbackReceivedOn?: string | null;
  inventoryTracked?: boolean;
  nextFollowUpOn: string | null;
  followUps: { id: string; note: string; occurredOn: string; recordedAt: string }[];
}
export interface Revision<T> {
  id: string; entityId: string; entityType: Kind; parents: string[];
  createdAt: string; actor: string; action: string; reason: string; data: T;
  accountName?: string;
  accountLocation?: string;
}
export interface WorkspaceStorage { storageBackend?: 'drive' | 'firestore'; generation?: string | null }
export interface Meta extends WorkspaceStorage { syncedAt: string | null; conflictCount: number; complete: boolean }
export interface Page<T> extends Meta { items: Revision<T>[]; total: number; dateBasis?: string }
export interface Detail<T> extends Meta { revision: Revision<T> }
export interface RecordRelations {
  account: Revision<Account> | null;
  contact: Revision<Contact> | null;
  spic?: SpicTerms | null;
  spics?: SpicTerms[];
  errors: { account?: string; contact?: string; spic?: string };
}
export interface RecordWorkspace extends Detail<SalesRecord> { related: RecordRelations }
export interface Save<T> extends Detail<T> {
  warning: string | null;
  revisionIsCurrent?: boolean;
  related?: RecordRelations;
}
export interface Me extends WorkspaceStorage { email: string; mode: 'demo' | 'production'; today: string; manufacturingEnabled?: boolean }
export interface BackupCounts {
  account: number; contact: number; record: number; revisions: number;
  engineer?: number; service_record?: number; service_attachment?: number; service_plan?: number;
  products?: number; manufacturingRecords?: number;
}
export interface Backup {
  id: string; name: string; createdAt: string;
  source: 'manual' | 'scheduled' | 'migration' | 'pre-restore';
  protected: boolean; counts: BackupCounts; sizeBytes: number;
}
export interface BackupSettings {
  mode: 'demo' | 'production'; storageBackend: 'drive' | 'firestore';
  location: string; folderUrl: string | null;
  schedule: { enabled: boolean; active?: boolean; weekday: 'Sunday'; time: '02:00'; timezone: 'Asia/Kolkata' };
  retention: 10; backups: Backup[]; lastBackupAt: string | null; lastError: string | null;
  canBackup: boolean; canRestore: boolean; generation: string | null;
  manufacturingEnabled?: boolean; includesManufacturing?: boolean;
}
export interface BackupPreview {
  token: string; backup: Backup; generation: string; warnings: string[]; expiresAt: string;
}
export interface CleanupSelection { entityId: string; baseRevision: string }
export interface CleanupRequest { writeId: string; records: CleanupSelection[]; confirmation: 'DELETE' }
export interface CleanupSettings {
  items: (CleanupSelection & { accountName: string; productNotes: string; discarded: boolean; closedOn: string | null })[];
  total: number; generation: string | null; canDelete: boolean;
  pending: CleanupRequest | null; cleanupInProgress: boolean; lastError: string | null;
}
export interface CleanupResult {
  deletedIds: string[]; deletedCount: number; savedVersionsRemoved: number;
  kept: { entityId: string; reason: string }[];
}
export interface Dashboard extends Meta { counts: Record<string, number> }
export const views: Record<string, { title: string; description: string; stages: readonly Stage[] }> = {
  all: { title: 'All sales records', description: 'Every enquiry, including discarded records, ordered by lead acquired date.', stages },
  leads: { title: 'New leads', description: 'Only records currently at New lead.', stages: ['new_lead'] },
  followups: { title: 'Follow-ups', description: 'Only records currently at Follow-up, with or without a quotation number.', stages: ['follow_up'] },
  orders: { title: 'Order in hand', description: 'Confirmed orders waiting to be dispatched.', stages: ['order_received'] },
  dispatched: { title: 'Dispatched', description: 'Only records currently dispatched and awaiting delivery.', stages: ['dispatched'] },
  delivered: { title: 'Delivered', description: 'Only records currently delivered, not yet closed.', stages: ['delivered'] },
  closed: { title: 'Closed', description: 'Delivered, payment received, and complete.', stages: ['closed'] },
  pending: { title: 'Payment pending', description: 'Dispatched and delivered sales awaiting payment receipt confirmation, across all dates.', stages: ['dispatched', 'delivered'] },
  paid: { title: 'Payment received', description: 'Orders with payment receipt confirmed.', stages: stages.slice(2) },
  'feedback-pending': { title: 'Feedback pending', description: 'Closed sales records awaiting feedback. Confirm feedback receipt on the record to remove it from this list.', stages: ['closed'] },
  discarded: { title: 'Discarded', description: 'Records set aside with a remark. Original stages and history are retained.', stages },
};
export function currentStageDates(data: SalesRecord): Partial<Record<Stage, string>> {
  const dates = data.stageDates;
  if ((data.workflowVersion ?? 1) < 3 && !dates.follow_up && dates.quotation_sent) {
    return { ...dates, follow_up: dates.quotation_sent };
  }
  return dates;
}
export function currentStage(data: SalesRecord): Stage {
  const dates = currentStageDates(data);
  return [...stages].reverse().find(s => dates[s]) || 'new_lead';
}
export const formatDate = (value?: string | null) => value
  ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
    .format(new Date(value.length === 10 ? `${value}T12:00:00+05:30` : value))
  : 'Not set';
