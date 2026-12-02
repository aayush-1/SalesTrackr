import type { Account, Detail, Revision } from './types';

export const engineerTypes = { mechanical: 'Mechanical', electrical: 'Electrical', both: 'Both' };
export const serviceStages = { lead: 'Lead', in_progress: 'In progress', completed: 'Completed' };
export const serviceViews = {
  leads: { label: 'Leads', title: 'Service leads', status: 'lead', discarded: false, description: 'New service enquiries waiting to start.' },
  'in-progress': { label: 'In progress', title: 'Services in progress', status: 'in_progress', discarded: false, description: 'Service visits currently in progress.' },
  completed: { label: 'Completed', title: 'Completed services', status: 'completed', discarded: false, description: 'Completed service visits and their reports.' },
  discarded: { label: 'Discarded', title: 'Discarded services', status: '', discarded: true, description: 'Discarded service records with retained history and reports.' },
} as const;
export type ServiceView = keyof typeof serviceViews;
export const serviceIssues = {
  breakdown: 'Breakdown', preventive_with_spares: 'Preventive with spares',
  preventive_without_spares: 'Preventive without spares',
};
export const serviceCoverage = { amc: 'AMC', chargeable: 'Chargeable', complimentary: 'Complimentary' };
export interface Engineer {
  name: string; phone: string; email: string; engineerType: keyof typeof engineerTypes; active: boolean;
}
export interface ServiceRecord {
  accountId: string; machineId: string | null; machineName: string; engineerIds: string[];
  engineers: { id: string; name: string; engineerType: keyof typeof engineerTypes }[];
  status: keyof typeof serviceStages; startOn: string | null; finishedOn: string | null;
  issueType: keyof typeof serviceIssues; coverage: keyof typeof serviceCoverage;
  issueDescription: string; activities: string; suggestion: string; nextServiceOn: string | null;
  customerFeedback: string; discarded: boolean; discardNote: string; fileRoutingLocked: boolean;
}
export interface ServiceWorkspace extends Detail<ServiceRecord> {
  related: { account: Revision<Account> | null; engineers: Revision<Engineer>[]; errors: string[] };
}
export interface ServiceAttachment {
  serviceRecordId: string; originalName: string; storedName: string; sizeBytes: number;
  driveUrl: string; folderUrl: string; pathAtUpload: string; uploadedAt: string; uploadedBy: string;
  active: boolean; withdrawalReason: string;
}
export interface NextService {
  entityId: string; accountId: string; accountName: string; machineId: string;
  machineName: string; nextServiceOn: string; suggestion: string;
  revisionId: string; status: 'scheduled' | 'completed' | 'cancelled';
  completedOn?: string | null;
  due: 'overdue' | 'today' | 'upcoming';
}
export interface ManualServicePlan {
  accountId: string; machineId: string | null; machineName: string;
  nextServiceOn: string; suggestion: string; active: boolean; completedOn?: string | null;
}
export interface ServiceUpload {
  id: string; name: string; size: number; sha256: string; completed: boolean;
}
