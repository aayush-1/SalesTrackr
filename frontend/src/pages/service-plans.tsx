import { useContext, useEffect, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, List, Plus, X } from 'lucide-react';
import { useOutletContext } from 'react-router-dom';
import { api, RefreshContext, useResource, useSave } from '../api';
import { Alert, Completeness, Empty, Field, Loading, Modal, PageHeader, SaveButton, TrackedForm, markFormSaved } from '../components';
import type { Account, Me, Meta, Revision } from '../types';
import { formatDate } from '../types';
import type { ManualServicePlan, NextService } from '../service-types';
import { machineLabel, useDirectory } from './sales-parts';
import { CustomerPicker, ServiceCustomer, ServiceGate, ServicePagination } from './services';

type PlanSeed = { entityId?: string; revisionId?: string; accountId?: string; machineId?: string; nextServiceOn?: string; suggestion?: string };
const planStatuses = { scheduled: 'Scheduled', completed: 'Completed', cancelled: 'Cancelled' };
const query = (values: Record<string, string>) => new URLSearchParams(Object.entries(values).filter(([, value]) => value));
const iso = (date: Date) => date.toISOString().slice(0, 10);
const monthDate = (month: string, day = 1, offset = 0) => {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + offset, day));
};

function useCalendarPlans(path: string | null) {
  const { version } = useContext(RefreshContext);
  const [state, setState] = useState<{ items: NextService[]; meta: Meta | null; loading: boolean; error: string }>({
    items: [], meta: null, loading: !!path, error: '',
  });
  useEffect(() => {
    const controller = new AbortController();
    setState({ items: [], meta: null, loading: !!path, error: '' });
    if (!path) return () => controller.abort();
    (async () => {
      const items: NextService[] = [];
      let total = 1, identity = '', meta: Meta | null = null;
      while (items.length < total) {
        const page = await api<Meta & { items: NextService[]; total: number; sequence: number }>(
          `${path}&limit=200&offset=${items.length}`, { signal: controller.signal });
        const next = `${page.generation}:${page.sequence}`;
        if (identity && identity !== next || !page.items.length && items.length < page.total) {
          throw new Error('Service plans changed while loading the calendar. Refresh plans and retry.');
        }
        identity = next; meta = page; total = page.total; items.push(...page.items);
      }
      if (!controller.signal.aborted) setState({ items, meta, loading: false, error: '' });
    })().catch(error => {
      if (!controller.signal.aborted) setState({ items: [], meta: null, loading: false, error: error.message });
    });
    return () => controller.abort();
  }, [path, version]);
  return state;
}

export function NextServicePage() { return <ServiceGate><NextServicePlans /></ServiceGate>; }
function NextServicePlans() {
  const me = useOutletContext<Me>(), { refresh } = useContext(RefreshContext);
  const accounts = useDirectory<Revision<Account>>('/accounts');
  const [filters, setFilters] = useState<Record<string, string>>({}), [offset, setOffset] = useState(0);
  const [view, setView] = useState<'list' | 'month'>('month');
  const [month, setMonth] = useState(me.today.slice(0, 7)), [day, setDay] = useState(me.today);
  const [editing, setEditing] = useState<PlanSeed | null>(null);
  const [changing, setChanging] = useState<{ row: NextService; status: NextService['status'] } | null>(null);
  const machines = accounts.items.find(row => row.entityId === filters.accountId)?.data.machines || [];
  const resource = useResource<Meta & { items: NextService[]; total: number }>(view === 'list'
    ? `/next-service?${query({ ...filters, offset: String(offset) })}` : null);
  const calendar = useCalendarPlans(view === 'month' ? `/next-service?${query({
    accountId: filters.accountId || '', machineId: filters.machineId || '', due: filters.due || '', status: filters.status || 'scheduled',
    start: `${month}-01`, end: iso(monthDate(month, 0, 1)),
  })}` : null);
  const update = (key: string, value: string) => { setFilters(old => ({ ...old, [key]: value, ...(key === 'accountId' ? { machineId: '' } : {}) })); setOffset(0); };
  const changeMonth = (value: string) => { setMonth(value); setDay(value === me.today.slice(0, 7) ? me.today : `${value}-01`); };
  const seed = (nextServiceOn = view === 'month' ? day : me.today): PlanSeed => ({
    accountId: filters.accountId || '', machineId: filters.machineId === 'common' ? '' : filters.machineId || '', nextServiceOn,
  });
  return <><PageHeader eyebrow="SERVICE PLANNING" title="Next Service"
    description={`Schedule any number of separate days for a customer or machine. Plans and service records are managed independently. Today: ${formatDate(me.today)}.`}
    action={<div className="service-plan-actions"><button className="button" onClick={() => refresh()}>Refresh plans</button>
      {me.permissions.includes('service.access') && <button className="button primary" onClick={() => setEditing(seed())}><Plus size={16} />Add service plan</button>}</div>} />
    <section className="panel details-panel" aria-label="Service plan filters"><div className="form-grid">
      <Field label="Customer"><select value={filters.accountId || ''} onChange={e => update('accountId', e.target.value)}><option value="">All customers</option>{accounts.items.map(row => <option key={row.entityId} value={row.entityId}>{row.data.name}</option>)}</select></Field>
      <Field label="Machine"><select value={filters.machineId || ''} onChange={e => update('machineId', e.target.value)}><option value="">All machines / Common</option><option value="common">Common</option>{machines.map(m => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}</select></Field>
      <Field label="Plan status"><select value={filters.status || 'scheduled'} onChange={e => update('status', e.target.value)}>{Object.entries(planStatuses).map(([value, name]) => <option key={value} value={value}>{name}</option>)}<option value="all">All plans</option></select></Field>
      <Field label="Due status"><select value={filters.due || ''} onChange={e => update('due', e.target.value)}><option value="">All dates</option><option value="overdue">Overdue</option><option value="today">Due today</option><option value="upcoming">Upcoming</option></select></Field>
      {view === 'list' && <><Field label="Due from"><input type="date" value={filters.start || ''} onChange={e => update('start', e.target.value)} /></Field>
        <Field label="Due to"><input type="date" value={filters.end || ''} onChange={e => update('end', e.target.value)} /></Field></>}
    </div></section>
    <div className="service-plan-actions service-view-switch" role="group" aria-label="Service plan view">
      <button className={`button ${view === 'list' ? 'primary' : ''}`} aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={16} />List</button>
      <button className={`button ${view === 'month' ? 'primary' : ''}`} aria-pressed={view === 'month'} onClick={() => setView('month')}><CalendarDays size={16} />Month calendar</button>
    </div>
    {(accounts.error || (view === 'list' ? resource.error : calendar.error)) && <Alert>{accounts.error || (view === 'list' ? resource.error : calendar.error)}</Alert>}
    {view === 'list' ? <>{resource.loading && <Loading />}{resource.data && <section className="panel"><Completeness meta={resource.data} />
      <PlanTable rows={resource.data.items} edit={setEditing} change={(row, status) => setChanging({ row, status })} />
      <ServicePagination offset={offset} total={resource.data.total} change={setOffset} /></section>}</>
      : <><section className="panel details-panel service-calendar-panel" aria-label="Monthly service calendar">
        <div className="service-calendar-toolbar">
          <button className="button" aria-label="Previous month" disabled={month === '1000-01'} onClick={() => changeMonth(iso(monthDate(month, 1, -1)).slice(0, 7))}><ChevronLeft size={18} /></button>
          <Field label="Month"><input type="month" min="1000-01" max="9999-12" value={month} onChange={event => {
            const value = event.target.value;
            if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value >= '1000-01') changeMonth(value);
          }} /></Field>
          <button className="button" aria-label="Next month" disabled={month === '9999-12'} onClick={() => changeMonth(iso(monthDate(month, 1, 1)).slice(0, 7))}><ChevronRight size={18} /></button>
          <button className="button" onClick={() => { changeMonth(me.today.slice(0, 7)); setDay(me.today); }}>Today</button>
        </div>
        <p className="muted">Select a day to see its full service list. Customer and machine names appear on each scheduled date.</p>
        {calendar.meta && <Completeness meta={calendar.meta} />}
        {calendar.loading ? <Loading /> : !calendar.error && <ServiceCalendar month={month} day={day} today={me.today} rows={calendar.items} select={setDay} />}
      </section>
        {!calendar.loading && !calendar.error && <section className="panel" aria-label="Selected day services">
          <div className="section-heading"><h2>Services on {formatDate(day)}</h2>{me.permissions.includes('service.access') && <button className="text-button" onClick={() => setEditing(seed(day))}>Add service on this day</button>}</div>
          <PlanTable rows={calendar.items.filter(row => row.nextServiceOn === day)} edit={setEditing} change={(row, status) => setChanging({ row, status })} />
        </section>}</>}
    {editing && <ManualPlanEditor seed={editing} close={() => setEditing(null)} />}
    {changing && <PlanStatusEditor {...changing} close={() => setChanging(null)} />}
  </>;
}

function PlanTable({ rows, edit, change }: { rows: NextService[]; edit: (row: NextService) => void; change: (row: NextService, status: NextService['status']) => void }) {
  if (!rows.length) return <Empty title="No scheduled service" text="Add a service plan directly, or record the next date when completing a visit." />;
  return <div className="table-scroll"><table className="service-plan-table" aria-label="Next Service"><thead><tr><th>Planned date</th><th>Status</th><th>Customer</th><th>Machine</th><th>Suggestion</th><th>Actions</th></tr></thead>
    <tbody>{rows.map(row => <tr key={row.entityId}><td>{formatDate(row.nextServiceOn)}</td><td>{row.status !== 'scheduled' ? planStatuses[row.status] : row.due === 'today' ? 'Due today' : row.due === 'overdue' ? 'Overdue' : 'Upcoming'}</td>
      <td><ServiceCustomer id={row.accountId} name={row.accountName} /></td><td>{row.machineName || 'Common'}</td><td className="pre-wrap">{row.suggestion || 'Not added'}</td>
      <td><div className="service-plan-actions"><button className="text-button" onClick={() => edit(row)}>Change date / notes</button>
        {row.status === 'scheduled' ? <><button className="text-button" onClick={() => change(row, 'completed')}>Mark completed</button>
          <button className="text-button" onClick={() => change(row, 'cancelled')}>Cancel plan</button></>
          : <button className="text-button" onClick={() => change(row, 'scheduled')}>Reopen plan</button>}</div></td>
    </tr>)}</tbody></table></div>;
}

function ServiceCalendar({ month, day, today, rows, select }: {
  month: string; day: string; today: string; rows: NextService[]; select: (day: string) => void;
}) {
  const first = monthDate(month).getUTCDay(), days = monthDate(month, 0, 1).getUTCDate();
  const weeks = Math.ceil((first + days) / 7);
  const byDay = new Map<string, NextService[]>();
  for (const row of rows) byDay.set(row.nextServiceOn, [...(byDay.get(row.nextServiceOn) || []), row]);
  return <div className="table-scroll"><table className="service-calendar" aria-label={`Services in ${month}`}>
    <thead><tr>{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{Array.from({ length: weeks }, (_, week) => <tr key={week}>{Array.from({ length: 7 }, (_, weekday) => {
      const number = week * 7 + weekday - first + 1;
      if (number < 1 || number > days) return <td key={weekday} className="service-calendar-blank" />;
      const value = `${month}-${String(number).padStart(2, '0')}`, plans = byDay.get(value) || [];
      return <td key={weekday}><button className={`service-calendar-day ${value === today ? 'is-today' : ''}`} aria-pressed={value === day}
        aria-label={`${formatDate(value)}: ${plans.length} ${plans.length === 1 ? 'service' : 'services'}`} onClick={() => select(value)}>
        <span className="service-calendar-date">{number}{plans.length > 0 && <small>{plans.length}</small>}</span>
        {plans.slice(0, 3).map(row => <span className={`service-calendar-event ${row.status === 'scheduled' ? row.due : row.status}`} key={row.entityId} title={`${row.accountName} - ${row.machineName || 'Common'}${row.suggestion ? `: ${row.suggestion}` : ''}`}>
          <strong>{row.accountName}</strong><span>{row.machineName || 'Common'}</span>
          {row.status !== 'scheduled' && <span>{planStatuses[row.status]}</span>}
        </span>)}{plans.length > 3 && <span className="service-calendar-more">+{plans.length - 3} more</span>}
      </button></td>;
    })}</tr>)}</tbody></table></div>;
}

function ManualPlanEditor({ seed, close }: { seed: PlanSeed; close: () => void }) {
  const me = useOutletContext<Me>();
  const accounts = useDirectory<Revision<Account>>('/accounts');
  const [account, setAccount] = useState(seed.accountId || ''), [machine, setMachine] = useState(seed.machineId || '');
  const [dates, setDates] = useState<string[]>(seed.nextServiceOn ? [seed.nextServiceOn] : []);
  const save = useSave<ManualServicePlan>('service_plan', seed.entityId, seed.revisionId);
  const machines = accounts.items.find(row => row.entityId === account)?.data.machines || [];
  return <Modal title="Service plan" onClose={close}><TrackedForm onSubmit={async event => {
    event.preventDefault();
    if (!account || !dates.length || !dates[0]) return;
    const form = event.currentTarget, values = new FormData(form);
    const data = { accountId: account, machineId: machine || null, suggestion: values.get('suggestion') };
    const result = await save.save(seed.entityId ? `/next-service/${seed.entityId}` : '/next-service',
      { ...data, ...(seed.entityId ? { nextServiceOn: dates[0] } : { dates }) },
      seed.entityId ? 'PATCH' : 'POST');
    if (result) { markFormSaved(form); close(); }
  }}>
    <p>{seed.entityId ? 'Changes apply only to this plan.' : 'Select dates on the calendar. Each selected day becomes a separate plan with these notes.'} Only one scheduled plan is allowed per customer, machine and date. Service records are managed separately.</p>
    {accounts.error && <Alert>{accounts.error}</Alert>}
    <fieldset className="service-plan-fields" disabled={save.busy}><div className="form-grid">
      <Field label="Customer *">{seed.entityId ? <select value={account} disabled><option value={account}>{accounts.items.find(row => row.entityId === account)?.data.name || 'Loading customer...'}</option></select>
        : <CustomerPicker value={account} onChange={value => { setAccount(value); setMachine(''); }} customers={accounts.items} loading={accounts.loading || save.unconfirmed} />}</Field>
      <Field label="Machine" hint="Optional; Common schedules a company-wide service."><select value={machine} disabled={!!seed.entityId || !account || save.unconfirmed} onChange={e => setMachine(e.target.value)}><option value="">Common</option>{machines.map(m => <option key={m.id} value={m.id}>{machineLabel(m)}</option>)}</select></Field>
    </div>
      {seed.entityId ? <Field label="Next service date *"><input type="date" required readOnly={save.unconfirmed} value={dates[0] || ''}
        onChange={event => setDates([event.target.value])} /></Field>
        : <ServiceDatePicker dates={dates} change={setDates} today={me.today} disabled={save.busy || save.unconfirmed} />}
      <Field label="Suggestion / service plan" wide><textarea name="suggestion" rows={3} maxLength={10000} readOnly={save.unconfirmed} defaultValue={seed.suggestion || ''} /></Field>
    </fieldset>
    {save.error && <Alert>{save.error}</Alert>}
    <div className="form-footer"><SaveButton busy={save.busy} disabled={!account || !dates.length || !dates[0] || accounts.loading || !!accounts.error}>Save service plan</SaveButton></div>
  </TrackedForm></Modal>;
}

function ServiceDatePicker({ dates, change, today, disabled }: {
  dates: string[]; change: (dates: string[]) => void; today: string; disabled: boolean;
}) {
  const [month, setMonth] = useState((dates[0] || today).slice(0, 7));
  const first = monthDate(month).getUTCDay(), days = monthDate(month, 0, 1).getUTCDate();
  const update = (button: HTMLButtonElement, next: string[]) => {
    if (disabled) return;
    if (button.form) button.form.dataset.dirty = 'true';
    change([...next].sort());
  };
  return <section className="service-date-picker" aria-label="Service dates">
    <p>Click dates to select or deselect them, including dates in other months. Choose up to 31 dates per save.</p>
    <div className="service-date-picker-toolbar">
      <button type="button" className="button" aria-label="Previous month" disabled={disabled || month === '1000-01'}
        onClick={() => setMonth(iso(monthDate(month, 1, -1)).slice(0, 7))}><ChevronLeft size={18} /></button>
      <Field label="Calendar month"><input type="month" min="1000-01" max="9999-12" value={month} disabled={disabled}
        onChange={event => {
          event.stopPropagation();
          const value = event.target.value;
          if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value >= '1000-01') setMonth(value);
        }} /></Field>
      <button type="button" className="button" aria-label="Next month" disabled={disabled || month === '9999-12'}
        onClick={() => setMonth(iso(monthDate(month, 1, 1)).slice(0, 7))}><ChevronRight size={18} /></button>
      <button type="button" className="text-button" disabled={disabled} onClick={() => setMonth(today.slice(0, 7))}>Today</button>
    </div>
    <table className="service-date-picker-calendar" aria-label="Choose service dates">
      <thead><tr>{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{Array.from({ length: Math.ceil((first + days) / 7) }, (_, week) => <tr key={week}>{Array.from({ length: 7 }, (_, weekday) => {
        const number = week * 7 + weekday - first + 1;
        if (number < 1 || number > days) return <td key={weekday} />;
        const value = `${month}-${String(number).padStart(2, '0')}`, selected = dates.includes(value);
        return <td key={weekday}><button type="button" className="service-date-picker-day" aria-label={formatDate(value)}
          aria-pressed={selected} aria-current={value === today ? 'date' : undefined} disabled={disabled || !selected && dates.length >= 31}
          onClick={event => update(event.currentTarget, selected ? dates.filter(date => date !== value) : [...dates, value])}>{number}</button></td>;
      })}</tr>)}</tbody>
    </table>
    <div className="service-date-picker-summary"><strong role="status">{dates.length} {dates.length === 1 ? 'date' : 'dates'} selected</strong>
      <button type="button" className="text-button" disabled={disabled || !dates.length} onClick={event => update(event.currentTarget, [])}>Clear dates</button></div>
    {dates.length === 31 && <p className="muted">31-date limit reached. Deselect a day to choose another.</p>}
    {dates.length > 0 && <ul className="service-date-picker-selected" aria-label="Selected dates">{dates.map(date => <li key={date}>
      <button type="button" disabled={disabled} aria-label={`Remove ${formatDate(date)}`}
        onClick={event => update(event.currentTarget, dates.filter(value => value !== date))}>{formatDate(date)}<X size={12} aria-hidden="true" /></button>
    </li>)}</ul>}
  </section>;
}

function PlanStatusEditor({ row, status, close }: { row: NextService; status: NextService['status']; close: () => void }) {
  const save = useSave<ManualServicePlan>('service_plan', row.entityId, row.revisionId);
  const action = status === 'completed' ? 'Mark completed' : status === 'cancelled' ? 'Cancel plan' : 'Reopen plan';
  return <Modal title={action} onClose={close}><TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget;
    const result = await save.save(`/next-service/${row.entityId}/status`, { status, reason: new FormData(form).get('reason') || '' });
    if (result) { markFormSaved(form); close(); }
  }}>
    <p>{action}: {row.accountName} / {row.machineName || 'Common'} on {formatDate(row.nextServiceOn)}. Other plans and all service records remain unchanged. History is retained.</p>
    <Field label={status === 'cancelled' ? 'Reason *' : 'Note'}><textarea name="reason" required={status === 'cancelled'} disabled={save.busy} readOnly={save.unconfirmed} maxLength={10000} rows={3} /></Field>
    {save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy}>{action}</SaveButton></div>
  </TrackedForm></Modal>;
}
