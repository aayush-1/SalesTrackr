import { useContext, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Link, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { RefreshContext, useResource, useSave } from '../api';
import { Alert, Back, Completeness, Empty, Field, Loading, Modal, PageHeader, SaveButton, TrackedForm, markFormSaved } from '../components';
import type { Account, Me, Meta, Page, Revision } from '../types';
import { formatDate } from '../types';
import { engineerTypes, serviceCoverage, serviceIssues, serviceStages, serviceViews } from '../service-types';
import type { Engineer, NextService, ServiceRecord, ServiceView, ServiceWorkspace } from '../service-types';
import { machineLabel, useDirectory } from './sales-parts';
import { ServiceReports } from './service-reports';

const options = (values: Record<string, string>) => Object.entries(values).map(([key, label]) => <option key={key} value={key}>{label}</option>);
const reference = (id: string) => `SR-${id.slice(0, 12)}`;
const queryString = (values: Record<string, string>) => new URLSearchParams(Object.entries(values).filter(([, value]) => value !== ''));
const serviceFieldLabels = {
  machineId: 'Machine', issueType: 'Type of issue', coverage: 'Service coverage', engineerIds: 'Engineers on duty',
  issueDescription: 'Issue description', activities: 'Activities performed', suggestion: 'Suggestion / next service plan',
  customerFeedback: 'Customer feedback', nextServiceOn: 'Next service date',
} as const;
type EditableServiceField = keyof typeof serviceFieldLabels;
function serviceFields(data: ServiceRecord) {
  return {
    accountId: data.accountId, machineId: data.machineId, engineerIds: data.engineerIds,
    issueType: data.issueType, coverage: data.coverage, issueDescription: data.issueDescription,
    activities: data.activities, suggestion: data.suggestion, nextServiceOn: data.nextServiceOn,
    customerFeedback: data.customerFeedback,
  };
}
export function ServiceGate({ children }: { children: React.ReactNode }) {
  const me = useOutletContext<Me>();
  return me.storageBackend === 'firestore' ? children : <Alert>Service management requires the Firestore workspace.</Alert>;
}
export function ServicePagination({ offset, total, change, size = 25 }: { offset: number; total: number; change: (offset: number) => void; size?: number }) {
  return <div className="pagination"><span>{total ? offset + 1 : 0}-{Math.min(offset + size, total)} of {total}</span><div>
    <button disabled={!offset} onClick={() => change(Math.max(0, offset - size))}>Previous</button>
    <button disabled={offset + size >= total} onClick={() => change(offset + size)}>Next</button>
  </div></div>;
}

export function EngineersPage() { return <ServiceGate><Engineers /></ServiceGate>; }
function Engineers() {
  const [search, setSearch] = useState(''), [type, setType] = useState(''), [active, setActive] = useState('true');
  const [offset, setOffset] = useState(0), [editing, setEditing] = useState<Revision<Engineer> | 'new' | null>(null);
  const resource = useResource<Page<Engineer>>(`/engineers?${new URLSearchParams({ search, engineerType: type, active, offset: String(offset), limit: '25' })}`);
  return <><PageHeader eyebrow="SERVICE DIRECTORY" title="Engineers" description="Service engineers and their contact details. Inactive engineers remain in historical assignments."
    action={<button className="button primary" onClick={() => setEditing('new')}>Add engineer</button>} />
    <div className="panel details-panel"><div className="form-grid">
      <Field label="Search engineers"><input value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} /></Field>
      <Field label="Engineer type"><select value={type} onChange={event => { setType(event.target.value); setOffset(0); }}><option value="">All types</option>{options(engineerTypes)}</select></Field>
      <Field label="Engineer status"><select value={active} onChange={event => { setActive(event.target.value); setOffset(0); }}><option value="true">Active</option><option value="false">Inactive</option><option value="all">All</option></select></Field>
    </div></div>
    {resource.error && <Alert>{resource.error}</Alert>}{resource.loading && <Loading />}
    {resource.data && <section className="panel"><Completeness meta={resource.data} />{!resource.data.total ? <Empty title="No engineers found" text="Add an engineer or adjust the filters." /> : <div className="table-scroll"><table aria-label="Engineers"><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th>Type</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>{resource.data.items.map(row => <tr key={row.entityId}><td>{row.data.name}</td><td>{row.data.phone}</td><td>{row.data.email || 'Not added'}</td><td>{engineerTypes[row.data.engineerType]}</td><td>{row.data.active ? 'Active' : 'Inactive'}</td><td><button className="text-button" onClick={() => setEditing(row)}>Edit {row.data.name}</button></td></tr>)}</tbody></table></div>}
      <ServicePagination offset={offset} total={resource.data.total} change={setOffset} /></section>}
    {editing && <EngineerEditor row={editing === 'new' ? undefined : editing} close={() => setEditing(null)} />}
  </>;
}
function EngineerEditor({ row, close }: { row?: Revision<Engineer>; close: () => void }) {
  const save = useSave<Engineer>('engineer', row?.entityId, row?.id);
  return <Modal title={row ? 'Edit engineer' : 'Add engineer'} onClose={close}><TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget, values = new FormData(form);
    const result = await save.save(row ? `/engineers/${row.entityId}` : '/engineers', {
      name: values.get('name'), phone: values.get('phone'), email: values.get('email'),
      engineerType: values.get('engineerType'), active: values.get('active') === 'true',
    }, row ? 'PATCH' : 'POST');
    if (result) { markFormSaved(form); close(); }
  }}><div className="form-grid">
    <Field label="Engineer name *"><input name="name" required maxLength={200} defaultValue={row?.data.name} /></Field>
    <Field label="Phone *"><input name="phone" type="tel" required maxLength={80} defaultValue={row?.data.phone} /></Field>
    <Field label="Email"><input name="email" type="email" maxLength={254} defaultValue={row?.data.email} /></Field>
    <Field label="Type *"><select name="engineerType" defaultValue={row?.data.engineerType || 'mechanical'}>{options(engineerTypes)}</select></Field>
    <Field label="Status"><select name="active" defaultValue={String(row?.data.active ?? true)}><option value="true">Active</option><option value="false">Inactive</option></select></Field>
  </div>{save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy}>Save engineer</SaveButton></div></TrackedForm></Modal>;
}

export function ServiceRecordsPage() {
  const { view } = useParams();
  if (view && !Object.hasOwn(serviceViews, view)) return <Alert>Unknown service view.</Alert>;
  const selected = view as ServiceView | undefined, spec = selected ? serviceViews[selected] : undefined;
  return <ServiceGate><PageHeader eyebrow="SERVICE WORKSPACE" title={spec?.title || 'Service Records'} description={spec?.description || 'Customer visits, engineers on duty and service reports.'}
    action={<Link className="button primary" to="/service-records/new">New service record</Link>} /><ServiceList key={selected || 'all'} view={selected} /></ServiceGate>;
}
export function ServiceList({ accountId, view }: { accountId?: string; view?: ServiceView }) {
  const spec = view ? serviceViews[view] : undefined;
  const simpleFilters = !!spec;
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [offset, setOffset] = useState(0);
  const accounts = useDirectory<Revision<Account>>(accountId ? null : '/accounts');
  const engineers = useDirectory<Revision<Engineer>>(simpleFilters ? null : '/engineers?active=all');
  const [params] = useSearchParams();
  const customer = accountId || filters.accountId || params.get('accountId') || '';
  const machines = accounts.items.find(row => row.entityId === customer)?.data.machines || [];
  const query = queryString({ ...filters, ...(spec ? { status: spec.status || filters.status || '', discarded: String(spec.discarded) } : {}), accountId: customer, offset: String(offset), limit: '25' });
  const resource = useResource<Page<ServiceRecord>>(`/service-records?${query}`);
  const update = (key: string, value: string) => { setFilters(old => ({ ...old, [key]: value, ...(key === 'accountId' ? { machineId: '' } : {}) })); setOffset(0); };
  return <><section className="panel details-panel" aria-label="Service filters"><div className="form-grid">
    {!simpleFilters && <Field label="Search service records"><input value={filters.search || ''} onChange={e => update('search', e.target.value)} /></Field>}
    {!accountId && <Field label="Customer filter"><select value={customer} onChange={e => update('accountId', e.target.value)}><option value="">All customers</option>{accounts.items.map(row => <option key={row.entityId} value={row.entityId}>{row.data.name}</option>)}</select></Field>}
    <Field label="Machine filter"><select value={filters.machineId || ''} onChange={e => update('machineId', e.target.value)}><option value="">All machines / Common</option><option value="common">Common</option>{machines.map(m => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}</select></Field>
    {!simpleFilters && <><Field label="Engineer filter"><select value={filters.engineerId || ''} onChange={e => update('engineerId', e.target.value)}><option value="">All engineers</option>{engineers.items.map(row => <option key={row.entityId} value={row.entityId}>{row.data.name}{row.data.active ? '' : ' (Inactive)'}</option>)}</select></Field>
    {([['status', 'Service stage', serviceStages], ['issueType', 'Issue filter', serviceIssues], ['coverage', 'Coverage filter', serviceCoverage]] as const).map(([key, label, values]) => <Field key={key} label={label}><select value={filters[key] || ''} onChange={e => update(key, e.target.value)}><option value="">All</option>{options(values)}</select></Field>)}
    <Field label="Date basis"><select value={filters.dateBasis || 'created'} onChange={e => update('dateBasis', e.target.value)}><option value="created">Created</option><option value="start">Started</option><option value="finish">Finished</option></select></Field>
    <Field label="From date"><input type="date" value={filters.start || ''} onChange={e => update('start', e.target.value)} /></Field>
    <Field label="To date"><input type="date" value={filters.end || ''} onChange={e => update('end', e.target.value)} /></Field>
    {!spec && <Field label="Record state"><select value={filters.discarded || 'false'} onChange={e => update('discarded', e.target.value)}><option value="false">Current records</option><option value="true">Discarded records</option></select></Field>}
    </>}
  </div></section>{(accounts.error || engineers.error || resource.error) && <Alert>{accounts.error || engineers.error || resource.error}</Alert>}{resource.loading && <Loading />}
    {resource.data && <section className="panel"><Completeness meta={resource.data} />{resource.data.total ? <ServiceTable rows={resource.data.items} /> : <Empty title="No service records found" text="Create a service record or adjust the filters." />}
      <ServicePagination offset={offset} total={resource.data.total} change={setOffset} /></section>}</>;
}
function ServiceTable({ rows }: { rows: Revision<ServiceRecord>[] }) {
  return <div className="table-scroll"><table aria-label="Service records"><thead><tr><th>Service</th><th>Customer</th><th>Machine</th><th>Issue</th><th>Coverage</th><th>Stage</th><th>Started</th><th>Finished</th><th>Engineers</th></tr></thead><tbody>
    {rows.map(row => <tr key={row.entityId}><td><Link to={`/service-records/${row.entityId}`}>{reference(row.entityId)}</Link></td><td><Link to={`/accounts/${row.data.accountId}`}>{row.accountName}</Link></td><td>{row.data.machineName || 'Common'}</td><td>{serviceIssues[row.data.issueType]}</td><td>{serviceCoverage[row.data.coverage]}</td><td>{row.data.discarded ? 'Discarded' : serviceStages[row.data.status]}</td><td>{formatDate(row.data.startOn)}</td><td>{formatDate(row.data.finishedOn)}</td><td>{row.data.engineers.map(e => e.name).join(', ') || 'Unassigned'}</td></tr>)}
  </tbody></table></div>;
}

export function NewServicePage() { return <ServiceGate><Back to="/service-records">Service Records</Back><PageHeader eyebrow="NEW SERVICE" title="New service record" description="Begins as a Lead. Select engineers before starting service." /><section className="panel details-panel"><ServiceEditor /></section></ServiceGate>; }
function CustomerPicker({ id, 'aria-describedby': describedBy, value, onChange, customers, loading }: {
  id?: string; 'aria-describedby'?: string; value: string; onChange: (value: string) => void;
  customers: Revision<Account>[]; loading: boolean;
}) {
  const input = useRef<HTMLInputElement>(null), listId = useId();
  const [open, setOpen] = useState(false), [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const selected = customers.find(customer => customer.entityId === value);
  const text = query ?? selected?.data.name ?? '';
  const matches = customers.filter(customer => customer.data.name.toLocaleLowerCase().includes((query || '').trim().toLocaleLowerCase()));
  const choose = (customer: Revision<Account>) => {
    // Choosing an option without typing does not emit TrackedForm's change event.
    if (customer.entityId !== value) {
      if (input.current?.form) input.current.form.dataset.dirty = 'true';
      onChange(customer.entityId);
    }
    setQuery(null); setOpen(false); setActive(-1);
  };
  useEffect(() => {
    input.current?.setCustomValidity(text && !selected ? 'Choose a customer from the list.' : '');
  }, [text, selected]);
  useEffect(() => { setActive(-1); }, [customers]);
  useEffect(() => {
    if (open && active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);
  return <div className="customer-picker">
    <input ref={input} id={id} aria-describedby={describedBy} role="combobox" autoComplete="off"
      aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
      required maxLength={200} disabled={loading} value={text} placeholder={loading ? 'Loading customers...' : 'Select or search a customer'}
      onFocus={() => { setOpen(true); setActive(-1); }} onClick={() => setOpen(true)}
      onChange={event => { setQuery(event.target.value); onChange(''); setOpen(true); setActive(-1); }}
      onBlur={() => { setOpen(false); setActive(-1); }}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault(); setOpen(true);
          setActive(index => !matches.length ? -1 : event.key === 'ArrowDown' ? (index + 1) % matches.length
            : index < 0 ? matches.length - 1 : (index - 1 + matches.length) % matches.length);
        } else if (event.key === 'Enter' && open) {
          event.preventDefault();
          const choice = matches[active] || (matches.length === 1 ? matches[0] : undefined);
          if (choice) choose(choice);
        } else if (event.key === 'Escape' && open) {
          event.preventDefault(); event.stopPropagation(); setOpen(false); setActive(-1);
        }
      }} />
    <button type="button" className="customer-picker-toggle" tabIndex={-1} aria-label="Toggle customer options"
      disabled={loading} aria-expanded={open} onPointerDown={event => event.preventDefault()} onClick={() => {
        input.current?.focus(); setActive(-1); setOpen(!open);
      }}><ChevronDown size={16} aria-hidden="true" /></button>
    {open && <div className="customer-picker-menu">
      <div id={listId} role="listbox" aria-label="Customers" className="customer-picker-options">
        {matches.map((customer, index) => <button key={customer.entityId} id={`${listId}-${index}`} type="button" role="option"
          tabIndex={-1} aria-selected={index === active || active === -1 && customer.entityId === value}
          onPointerMove={() => setActive(index)} onPointerDown={event => event.preventDefault()}
          onClick={() => choose(customer)}>{customer.data.name}</button>)}
      </div>
      {!matches.length && <p role="status">{query?.trim() ? 'No matching customers.' : 'No customers available.'}</p>}
    </div>}
  </div>;
}
function ServiceEditor({ row, close }: { row?: Revision<ServiceRecord>; close?: () => void }) {
  const [params] = useSearchParams(), navigate = useNavigate();
  const accounts = useDirectory<Revision<Account>>('/accounts'), engineers = useDirectory<Revision<Engineer>>('/engineers?active=all');
  const [account, setAccount] = useState(row?.data.accountId || params.get('accountId') || '');
  const [machine, setMachine] = useState(row?.data.machineId || '');
  const [assigned, setAssigned] = useState(row?.data.engineerIds || []);
  const save = useSave<ServiceRecord>('service_record', row?.entityId, row?.id);
  const machines = accounts.items.find(a => a.entityId === account)?.data.machines || [];
  return <TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget, values = new FormData(form);
    const data = { accountId: account, machineId: machine || null, engineerIds: assigned,
      issueType: values.get('issueType'), coverage: values.get('coverage'), issueDescription: values.get('issueDescription'),
      activities: values.get('activities'), suggestion: values.get('suggestion'), customerFeedback: values.get('customerFeedback'), nextServiceOn: values.get('nextServiceOn') || null };
    const result = await save.save(row ? `/service-records/${row.entityId}` : '/service-records', data, row ? 'PATCH' : 'POST');
    if (result) { markFormSaved(form); if (close) close(); else navigate(`/service-records/${result.revision.entityId}`); }
  }}>{(accounts.error || engineers.error) && <Alert>{accounts.error || engineers.error}</Alert>}<div className="form-grid">
    <Field label="Customer *" hint={row ? 'Customer is fixed after creation.' : undefined}>{row
      ? <select value={account} disabled><option value="">Select a customer</option>{accounts.items.map(a => <option key={a.entityId} value={a.entityId}>{a.data.name}</option>)}</select>
      : <CustomerPicker value={account} customers={accounts.items} loading={accounts.loading}
        onChange={value => { setAccount(value); setMachine(''); }} />}</Field>
    <Field label="Machine" hint={row?.data.fileRoutingLocked ? 'Fixed after the first report upload is prepared.' : 'Optional; leave Common for account-wide service.'}><select value={machine} disabled={!account || row?.data.fileRoutingLocked} onChange={e => setMachine(e.target.value)}><option value="">Common</option>{machines.map(m => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}</select></Field>
    <Field label="Type of issue *"><select name="issueType" defaultValue={row?.data.issueType || 'breakdown'}>{options(serviceIssues)}</select></Field>
    <Field label="Service coverage *"><select name="coverage" defaultValue={row?.data.coverage || 'chargeable'}>{options(serviceCoverage)}</select></Field>
    <fieldset className="field wide service-engineers"><legend>Engineers on duty</legend>{engineers.loading && <Loading />}{engineers.items.filter(e => e.data.active || assigned.includes(e.entityId)).map(e => <label key={e.entityId}><input type="checkbox" checked={assigned.includes(e.entityId)} onChange={event => setAssigned(old => event.target.checked ? [...old, e.entityId] : old.filter(id => id !== e.entityId))} />{e.data.name} - {engineerTypes[e.data.engineerType]} - {e.data.phone}{!e.data.active && ' (Inactive)'}</label>)}
      {!engineers.loading && !engineers.items.some(e => e.data.active) && <p><Link to="/engineers">Add an active engineer</Link> before starting service.</p>}</fieldset>
    <Field label="Issue description" wide><textarea name="issueDescription" maxLength={10000} rows={3} defaultValue={row?.data.issueDescription} /></Field>
    <Field label="Activities performed" hint="Describe work and spares used. No inventory is deducted." wide><textarea name="activities" maxLength={10000} rows={4} defaultValue={row?.data.activities} /></Field>
    <Field label="Suggestion / next service plan" hint="Duration, parts life, or recommended maintenance." wide><textarea name="suggestion" maxLength={10000} rows={3} defaultValue={row?.data.suggestion} /></Field>
    <Field label="Next service date"><input name="nextServiceOn" type="date" defaultValue={row?.data.nextServiceOn || ''} /></Field>
    <Field label="Customer feedback" wide><textarea name="customerFeedback" maxLength={10000} rows={3} defaultValue={row?.data.customerFeedback} /></Field>
  </div>{save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy} disabled={accounts.loading || engineers.loading || !!accounts.error || !!engineers.error}>{row ? 'Save service' : 'Create service record'}</SaveButton></div></TrackedForm>;
}

export function ServiceDetailPage() { return <ServiceGate><ServiceDetail /></ServiceGate>; }
function ServiceDetail() {
  const { id } = useParams();
  const resource = useResource<ServiceWorkspace>(`/service-records/${id}/detail`);
  const [action, setAction] = useState<'edit' | 'stage' | 'correct' | 'discard' | null>(null);
  const [editingField, setEditingField] = useState<EditableServiceField | null>(null);
  return <><Back to="/service-records">Service Records</Back>{resource.error && <Alert>{resource.error}</Alert>}{resource.loading && <Loading />}
    {resource.data && (() => {
      const row = resource.data.revision, data = row.data;
      const editField = (field: EditableServiceField) => !data.discarded && !(field === 'machineId' && data.fileRoutingLocked)
        ? <button className="text-button" aria-label={`Edit ${serviceFieldLabels[field]}`} onClick={() => setEditingField(field)}>Edit</button> : null;
      return <><PageHeader eyebrow="SERVICE RECORD" title={reference(row.entityId)} description={`${row.accountName} / ${data.machineName || 'Common'}`}
        action={!data.discarded && <button className="button" onClick={() => setAction('edit')}>Edit service</button>} />
        <Completeness meta={resource.data} />{resource.data.related.errors.map((error, index) => <Alert key={index}>{error}</Alert>)}
        {data.discarded && <Alert tone="warning">Discarded: {data.discardNote}. History and reports are retained.</Alert>}
        <section className="panel details-panel"><ol className="stages service-stages" aria-label="Service stages">{Object.entries(serviceStages).map(([stage, label], index) => <li key={stage} className={data.status === stage ? 'current reached' : ''}><div className="stage-circle">{index + 1}</div><strong>{label}</strong><small>{stage === 'in_progress' ? formatDate(data.startOn) : stage === 'completed' ? formatDate(data.finishedOn) : 'Service enquiry'}</small></li>)}</ol>
          {!data.discarded && <div className="timeline-actions"><button className="text-button" onClick={() => setAction('correct')}>Correct stage / dates or reopen</button>{data.status !== 'completed' && <button className="button primary" onClick={() => setAction('stage')}>{data.status === 'lead' ? 'Start service' : 'Complete service'}</button>}</div>}
        </section><section className="panel details-panel"><dl className="details-grid">
          <div><dt>Customer</dt><dd><Link to={`/accounts/${data.accountId}`}>{row.accountName}</Link></dd></div><div><dt className="service-field-heading">Machine {editField('machineId')}</dt><dd>{data.machineName || 'Common'}</dd></div>
          <div><dt className="service-field-heading">Type of issue {editField('issueType')}</dt><dd>{serviceIssues[data.issueType]}</dd></div><div><dt className="service-field-heading">Service coverage {editField('coverage')}</dt><dd>{serviceCoverage[data.coverage]}</dd></div>
          <div><dt className="service-field-heading">Engineers on duty {editField('engineerIds')}</dt><dd>{data.engineers.length ? data.engineers.map(e => <div key={e.id}>{e.name} - {engineerTypes[e.engineerType]}{resource.data!.related.engineers.find(current => current.entityId === e.id)?.data.active === false ? ' (Inactive)' : ''}</div>) : 'Unassigned'}</dd></div>
          <div><dt className="service-field-heading">Next service date {editField('nextServiceOn')}</dt><dd>{formatDate(data.nextServiceOn)}{data.nextServiceOn && <> - <Link to="/next-service">Current plans</Link></>}</dd></div>
        </dl>{(['issueDescription', 'activities', 'suggestion', 'customerFeedback'] as const).map(field => <section key={field} className="service-note" aria-labelledby={`service-note-${field}`}>
          <div className="service-field-heading"><h3 id={`service-note-${field}`}>{serviceFieldLabels[field]}</h3>{editField(field)}</div>
          <p className="pre-wrap">{data[field] || 'Not added'}</p>
        </section>)}</section>
        <ServiceReports row={row} /><ServiceHistory id={row.entityId} />
        {!data.discarded && <div className="form-footer"><button className="button danger" onClick={() => setAction('discard')}>Discard service</button></div>}
        {editingField && !data.discarded && <Modal title={`Edit ${serviceFieldLabels[editingField]}`} onClose={() => setEditingField(null)}>
          <ServiceFieldEditor key={`${row.id}-${editingField}`} row={row} field={editingField} account={resource.data.related.account} close={() => setEditingField(null)} />
        </Modal>}
        {action && <Modal title={action === 'edit' ? 'Edit service' : action === 'discard' ? 'Discard service' : action === 'correct' ? 'Correct service' : data.status === 'lead' ? 'Start service' : 'Complete service'} onClose={() => setAction(null)}>
          {action === 'edit' ? <ServiceEditor key={row.id} row={row} close={() => setAction(null)} /> : <ServiceAction key={`${row.id}-${action}`} row={row} action={action} close={() => setAction(null)} />}
        </Modal>}
      </>;
    })()}</>;
}
function ServiceFieldEditor({ row, field, account, close }: {
  row: Revision<ServiceRecord>; field: EditableServiceField; account: Revision<Account> | null; close: () => void;
}) {
  const save = useSave<ServiceRecord>('service_record', row.entityId, row.id);
  const engineers = useDirectory<Revision<Engineer>>(field === 'engineerIds' ? '/engineers?active=all' : null);
  const [assigned, setAssigned] = useState(row.data.engineerIds);
  const label = serviceFieldLabels[field];
  const machineUnavailable = field === 'machineId' && (!account || row.data.fileRoutingLocked);
  return <TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget;
    const input = String(new FormData(form).get('value') || '');
    const value = field === 'engineerIds' ? assigned : field === 'nextServiceOn' || field === 'machineId' ? input || null : input;
    const result = await save.save(`/service-records/${row.entityId}`, { ...serviceFields(row.data), [field]: value }, 'PATCH');
    if (result) { markFormSaved(form); close(); }
  }}>
    {field === 'engineerIds' ? <fieldset className="service-engineers"><legend>{label}</legend>
      {engineers.loading && <Loading />}{engineers.error && <Alert>{engineers.error}</Alert>}
      {engineers.items.filter(engineer => engineer.data.active || row.data.engineerIds.includes(engineer.entityId)).map(engineer => <label key={engineer.entityId}>
        <input type="checkbox" checked={assigned.includes(engineer.entityId)} onChange={event => setAssigned(old => event.target.checked ? [...old, engineer.entityId] : old.filter(id => id !== engineer.entityId))} />
        {engineer.data.name} - {engineerTypes[engineer.data.engineerType]} - {engineer.data.phone}{!engineer.data.active && ' (Inactive)'}
      </label>)}
      {!engineers.loading && !engineers.error && !engineers.items.some(engineer => engineer.data.active) && <p>No active engineers available. <Link to="/engineers">Manage engineers</Link></p>}
    </fieldset> : <Field label={label}>
      {field === 'nextServiceOn' ? <input type="date" name="value" defaultValue={row.data.nextServiceOn || ''} />
        : field === 'machineId' ? <select name="value" defaultValue={row.data.machineId || ''} disabled={machineUnavailable}><option value="">Common</option>{account?.data.machines?.map(machine => <option key={machine.id} value={machine.id}>{machineLabel(machine)}</option>)}</select>
        : field === 'issueType' || field === 'coverage' ? <select name="value" defaultValue={row.data[field]}>{options(field === 'issueType' ? serviceIssues : serviceCoverage)}</select>
        : <textarea name="value" rows={4} maxLength={10000} required={field === 'activities' && row.data.status === 'completed'} defaultValue={row.data[field]} />}
    </Field>}
    {machineUnavailable && <Alert>This machine cannot be changed. Refresh the record to review its current details.</Alert>}
    {save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy} disabled={machineUnavailable || engineers.loading || !!engineers.error}>Save changes</SaveButton></div>
  </TrackedForm>;
}
function ServiceAction({ row, action, close }: { row: Revision<ServiceRecord>; action: 'stage' | 'correct' | 'discard'; close: () => void }) {
  const me = useOutletContext<Me>(), save = useSave<ServiceRecord>('service_record', row.entityId, row.id);
  const [stage, setStage] = useState(action === 'correct' ? row.data.status : row.data.status === 'lead' ? 'in_progress' : 'completed');
  return <TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget, values = new FormData(form);
    const data = action === 'discard' ? { reason: values.get('reason') } : { status: stage,
      startOn: values.get('startOn') || null, finishedOn: values.get('finishedOn') || null,
      reason: values.get('reason') || '', ...(stage === 'completed' ? {
        activities: values.get('activities'), suggestion: values.get('suggestion'), nextServiceOn: values.get('nextServiceOn') || null,
      } : {}) };
    const result = await save.save(`/service-records/${row.entityId}/${action === 'discard' ? 'discard' : 'stage'}`, data);
    if (result) { markFormSaved(form); close(); }
  }}><div className="form-grid">
    {action === 'correct' && <Field label="Target stage"><select value={stage} onChange={e => setStage(e.target.value as ServiceRecord['status'])}>{options(serviceStages)}</select></Field>}
    {action !== 'discard' && stage !== 'lead' && <Field label="Actual start date *"><input type="date" name="startOn" required max={me.today} defaultValue={row.data.startOn || me.today} /></Field>}
    {action !== 'discard' && stage === 'completed' && <>
      <Field label="Actual finish date *"><input type="date" name="finishedOn" required max={me.today} defaultValue={row.data.finishedOn || me.today} /></Field>
      <Field label="Activities performed *" wide><textarea name="activities" required maxLength={10000} rows={4} defaultValue={row.data.activities} /></Field>
      <Field label="Suggestion / next service plan" wide><textarea name="suggestion" maxLength={10000} defaultValue={row.data.suggestion} /></Field>
      <Field label="Next service date" hint="Leaving this blank clears an older current plan if this is the latest completed visit."><input name="nextServiceOn" type="date" defaultValue={row.data.nextServiceOn || ''} /></Field>
    </>}
    {action !== 'stage' && <Field label="Reason *" wide><textarea name="reason" required maxLength={10000} /></Field>}
  </div>{save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy}>Confirm {action === 'discard' ? 'discard' : 'service stage'}</SaveButton></div></TrackedForm>;
}
function ServiceHistory({ id }: { id: string }) {
  const [offset, setOffset] = useState(0);
  const history = useResource<Page<ServiceRecord>>(`/entities/service_record/${id}/history?offset=${offset}&limit=10`);
  return <section className="panel details-panel"><h2>Service history</h2>{history.error && <Alert>{history.error}</Alert>}{history.loading && <Loading />}
    {history.data?.items.map(row => <details className="history-item" key={row.id}><summary>{row.action.replaceAll('_', ' ')} - {formatDate(row.createdAt)} - {row.actor}</summary>
      <p>{row.reason}</p><p>{serviceStages[row.data.status]} / {formatDate(row.data.startOn)} - {formatDate(row.data.finishedOn)}</p><p>{row.data.engineers.map(e => e.name).join(', ')}</p><p className="pre-wrap">{row.data.activities}</p><p className="pre-wrap">{row.data.suggestion}</p><p>Next service: {formatDate(row.data.nextServiceOn)}</p><p className="pre-wrap">{row.data.customerFeedback}</p></details>)}
    {history.data && <ServicePagination offset={offset} total={history.data.total} change={setOffset} size={10} />}</section>;
}

export function NextServicePage() { return <ServiceGate><NextServicePlans /></ServiceGate>; }
function NextServicePlans() {
  const me = useOutletContext<Me>(), { refresh } = useContext(RefreshContext);
  const accounts = useDirectory<Revision<Account>>('/accounts');
  const [filters, setFilters] = useState<Record<string, string>>({}), [offset, setOffset] = useState(0);
  const machines = accounts.items.find(row => row.entityId === filters.accountId)?.data.machines || [];
  const resource = useResource<Meta & { items: NextService[]; total: number }>(`/next-service?${queryString({ ...filters, offset: String(offset) })}`);
  const update = (key: string, value: string) => { setFilters(old => ({ ...old, [key]: value, ...(key === 'accountId' ? { machineId: '' } : {}) })); setOffset(0); };
  return <><PageHeader eyebrow="SERVICE PLANNING" title="Next Service" description={`Current plans from the latest completed visit for each customer and machine. Today: ${formatDate(me.today)}.`} action={<button className="button" onClick={() => refresh()}>Refresh plans</button>} />
    <section className="panel details-panel"><div className="form-grid">
      <Field label="Customer filter"><select value={filters.accountId || ''} onChange={e => update('accountId', e.target.value)}><option value="">All customers</option>{accounts.items.map(row => <option key={row.entityId} value={row.entityId}>{row.data.name}</option>)}</select></Field>
      <Field label="Machine filter"><select value={filters.machineId || ''} onChange={e => update('machineId', e.target.value)}><option value="">All machines / Common</option><option value="common">Common</option>{machines.map(m => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}</select></Field>
      <Field label="Due status"><select value={filters.due || ''} onChange={e => update('due', e.target.value)}><option value="">All scheduled plans</option><option value="overdue">Overdue</option><option value="today">Due today</option><option value="upcoming">Upcoming</option></select></Field>
      <Field label="Due from"><input type="date" value={filters.start || ''} onChange={e => update('start', e.target.value)} /></Field>
      <Field label="Due to"><input type="date" value={filters.end || ''} onChange={e => update('end', e.target.value)} /></Field>
    </div></section>{(resource.error || accounts.error) && <Alert>{resource.error || accounts.error}</Alert>}{resource.loading && <Loading />}
    {resource.data && <section className="panel"><Completeness meta={resource.data} />{!resource.data.total ? <Empty title="No scheduled service" text="Add a next-service date when completing a visit. A later completed visit without a date clears the previous plan." /> : <div className="table-scroll"><table aria-label="Next Service"><thead><tr><th>Due date</th><th>Status</th><th>Customer</th><th>Machine</th><th>Suggestion</th><th>Last service</th><th>Source</th></tr></thead><tbody>{resource.data.items.map(row => <tr key={row.entityId}><td>{formatDate(row.nextServiceOn)}</td><td>{row.due === 'today' ? 'Due today' : row.due === 'overdue' ? 'Overdue' : 'Upcoming'}</td><td><Link to={`/accounts/${row.accountId}`}>{row.accountName}</Link></td><td>{row.machineName || 'Common'}</td><td className="pre-wrap">{row.suggestion || 'Not added'}</td><td>{formatDate(row.finishedOn)}</td><td><Link to={`/service-records/${row.entityId}`}>{reference(row.entityId)}</Link></td></tr>)}</tbody></table></div>}<ServicePagination offset={offset} total={resource.data.total} change={setOffset} /></section>}
  </>;
}
