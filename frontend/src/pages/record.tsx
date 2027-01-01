import { useContext, useEffect, useRef, useState } from 'react';
import { ArchiveX, ArrowRight, Building2, CalendarDays, Check, CircleDollarSign, Clock3, History, MessageSquareText, Pencil, Plus } from 'lucide-react';
import { Link, useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { allAccounts, RefreshContext, useResource, useSave } from '../api';
import { Alert, Back, CheckCard, Field, Loading, Modal, PageHeader, PaymentBadge, SaveButton, StageBadge, Timeline, TrackedForm, formValues, markFormSaved } from '../components';
import { currentStage, formatDate, labels, stages } from '../types';
import type { Account, Contact, Me, Page, RecordWorkspace, Revision, SalePart, SalesRecord, SpicTerms } from '../types';
import { AccountForm } from './accounts';
import { countryKey, type CountryCatalog } from './account-country-names';
import { PartLines, SalesPartsPanel } from './sales-parts';

export function NewRecordPage() {
  const [query] = useSearchParams();
  const [accountId, setAccountId] = useState(query.get('accountId') || '');
  const [chosenMarket, setChosenMarket] = useState('domestic');
  const [contactId, setContactId] = useState('');
  const [parts, setParts] = useState<SalePart[]>([]);
  const [accounts, setAccounts] = useState<Revision<Account>[]>([]);
  const [accountError, setAccountError] = useState('');
  const [newAccount, setNewAccount] = useState(false);
  const [notice, setNotice] = useState('');
  const { version } = useContext(RefreshContext);
  const me = useOutletContext<Me | null>();
  const navigate = useNavigate();
  const { save, busy, error } = useSave<SalesRecord>('record');
  const catalog = useResource<CountryCatalog>('/accounts/countries');
  const marketOf = (row: Revision<Account>) => {
    const key = countryKey(row.data.country, catalog.data);
    return key === 'india' ? 'domestic' : key ? 'international' : 'unassigned';
  };
  const selected = accounts.find(row => row.entityId === accountId);
  const market = selected ? marketOf(selected) : chosenMarket;
  const options = accounts.filter(row => marketOf(row) === market);
  const canSwitch = () => !parts.length || window.confirm('Switch account and clear these part selections?');
  const selectAccount = (id: string, nextMarket = market) => {
    setChosenMarket(nextMarket);
    setAccountId(id); setContactId(''); setParts([]); setNotice('');
  };
  const contacts = useResource<{ items: Revision<Contact>[] }>(accountId ? `/contacts?accountId=${accountId}` : null);
  useEffect(() => {
    const controller = new AbortController();
    setAccountError('');
    allAccounts<Account>(controller.signal).then(setAccounts).catch(e => {
      if (!controller.signal.aborted) setAccountError(e instanceof Error ? e.message : 'Could not load accounts.');
    });
    return () => controller.abort();
  }, [version]);
  return <><Back to="/records">All sales records</Back><PageHeader eyebrow="START A NEW OPPORTUNITY" title="Create a sales record." description="One enquiry, one record. Follow it all the way to payment." />
    {notice && <Alert tone="success">{notice}</Alert>}
    <TrackedForm className="panel form-panel" onSubmit={async e => {
      const form = e.currentTarget;
      const get = formValues(e);
      const result = await save('/records', {
        accountId, contactId: get('contactId') || null, productNotes: get('productNotes'),
        notes: get('notes'), acquiredOn: get('acquiredOn') || null, quotationReference: '', parts,
      });
      if (result) { markFormSaved(form); navigate(`/records/${result.revision.entityId}`, { state: { notice: result.warning } }); }
    }}>
      <div className="form-section-title"><span>01</span><div><h2>Who is the enquiry for?</h2><p>Select an existing customer or create an account here.</p></div></div>
      <div className="form-grid">
        <Field label="Market"><select value={market} onChange={e => {
          if (!canSwitch()) return;
          selectAccount('', e.target.value);
        }}>
          <option value="domestic">Domestic (India)</option>
          <option value="international">International</option>
          {accounts.some(row => marketOf(row) === 'unassigned') && <option value="unassigned">Country not recorded</option>}
        </select></Field>
        <Field label="Account *"><select required value={accountId} onChange={e => {
          if (canSwitch()) selectAccount(e.target.value);
        }}><option value="">Select a company</option>{options.map(a => <option key={a.entityId} value={a.entityId}>{a.data.name}{a.data.address ? ` - ${a.data.address}` : ''}</option>)}</select></Field>
        <Field label="Contact person (optional)"><select name="contactId" value={contactId} onChange={e => setContactId(e.target.value)} disabled={!accountId}><option value="">No contact selected</option>{contacts.data?.items.map(c => <option value={c.entityId} key={c.entityId}>{c.data.name}</option>)}</select></Field>
        <Field label="Lead acquired date" hint="Leave blank to use today. Enter an actual date for an older enquiry."><input name="acquiredOn" type="date" max={me?.today} /></Field>
        <div className="inline-new"><button type="button" className="button" onClick={() => { if (canSwitch()) setNewAccount(true); }}><Plus size={16} />Create a new account</button></div>
      </div>
      {accountError && <Alert>{accountError}</Alert>}{catalog.error && <Alert>{catalog.error}</Alert>}{contacts.error && <Alert>{contacts.error}</Alert>}
      <div className="form-section-title"><span>02</span><div><h2>What is the requirement?</h2><p>Keep all related parts together in plain-language notes.</p></div></div>
      <div className="form-grid">
        <Field label="Product / requirement notes" wide><textarea name="productNotes" rows={5} maxLength={10000} placeholder="Part names, part numbers, quantities, specifications, sample requirements..." /></Field>
        <Field label="General notes" wide><textarea name="notes" rows={3} maxLength={10000} placeholder="Other context or customer requests" /></Field>
      </div>
      {me?.manufacturingEnabled && <div className="note-block"><h3>Catalog parts (optional)</h3><PartLines accountId={accountId} parts={parts} onChange={setParts} /></div>}
      <div className="info-note"><Check size={17} />New lead will be your first green stage. Quotation, order, and payment details come later.</div>
      {error && <Alert>{error}</Alert>}<div className="form-footer"><Link to="/records">Cancel</Link><SaveButton busy={busy}>Create sales record</SaveButton></div>
    </TrackedForm>
    {newAccount && <Modal title="Create an account" onClose={() => setNewAccount(false)}><AccountForm international={market !== 'domestic'} onCreated={row => {
      setAccounts(old => [...old.filter(a => a.entityId !== row.entityId), row]); selectAccount(row.entityId);
      setNewAccount(false); setNotice(`Account "${row.data.name}" is selected. Complete the enquiry below.`);
    }} /></Modal>}
  </>;
}

type Action = 'stage' | 'correction' | 'followup' | 'edit' | 'product' | 'discard';

function ActionForm({ row, action, done }: { row: Revision<SalesRecord>; action: Action; done: (warning: string | null) => void }) {
  const me = useOutletContext<Me | null>();
  const { save, busy, error, setError } = useSave<SalesRecord>('record', row.entityId, row.id);
  const data = row.data;
  const current = currentStage(data);
  const next = stages[stages.indexOf(current) + 1];
  const [target, setTarget] = useState<string>(action === 'correction' ? current : next);
  const [contactId, setContactId] = useState(data.contactId || '');
  const contacts = useResource<{ items: Revision<Contact>[] }>(action === 'edit' ? `/contacts?accountId=${data.accountId}` : null);
  return <TrackedForm onSubmit={async e => {
    const form = e.currentTarget;
    const get = formValues(e);
    let body: unknown;
    let suffix: string = action;
    try {
      if (action === 'stage' || action === 'correction') {
        suffix = 'stage';
        body = { stage: target, occurredOn: get('occurredOn') || null, reason: get('reason'),
          quotationReference: target === 'follow_up' ? get('quotationReference') : null };
      } else if (action === 'followup') {
        suffix = 'followups';
        body = { note: get('note'), occurredOn: get('occurredOn') || null, nextFollowUpOn: get('nextFollowUpOn') || null };
      } else if (action === 'product') {
        suffix = 'product-notes';
        body = { productNotes: get('productNotes') };
      } else if (action === 'discard') {
        body = { reason: get('reason') };
      } else {
        suffix = '';
        body = { accountId: data.accountId, contactId: get('contactId') || null,
          productNotes: get('productNotes'), notes: get('notes'), quotationReference: get('quotationReference') };
      }
      const result = await save(`/records/${row.entityId}${suffix ? `/${suffix}` : ''}`, body, action === 'edit' || action === 'product' ? 'PATCH' : 'POST');
      if (result) { markFormSaved(form); done(result.warning); }
    } catch (e) { setError(e instanceof Error ? e.message : 'Please check your entries.'); }
  }}>
    <div className="form-grid">
      {(action === 'stage' || action === 'correction') && <>
        <Field label={action === 'correction' ? 'Stage to correct / return to' : 'Next stage'} wide>
          <select value={target} onChange={e => setTarget(e.target.value)} disabled={action === 'stage'}>
            {(action === 'stage' ? [next] : stages.slice(0, stages.indexOf(current) + 1)).filter(Boolean).map(s => <option value={s} key={s}>{labels[s]}</option>)}
          </select>
        </Field>
        <Field label="Actual stage date" hint="If blank, today is recorded."><input key={target} name="occurredOn" type="date" max={me?.today} /></Field>
        {target === 'follow_up' && <Field label="Quotation number (optional)"><input name="quotationReference" maxLength={100} defaultValue={data.quotationReference} placeholder="e.g. Q-2026-001" /></Field>}
        {action === 'correction' && <><Field label="Correction reason *" wide><textarea name="reason" required maxLength={10000} rows={3} /></Field><div className="wide"><Alert tone="warning">Later stages will return to grey. Their old dates remain in history.{data.inventoryTracked && data.stageDates.dispatched && ' Returning to Order in hand or earlier restores the deducted stock.'}{data.feedbackReceived && ' Undo feedback received before reopening this record.'}</Alert></div></>}
      </>}
      {action === 'followup' && <>
        <Field label="Follow-up note *" wide><textarea name="note" required rows={4} maxLength={10000} placeholder="What was discussed? What happens next?" /></Field>
        <Field label="Actual follow-up date" hint="Leave blank to record today."><input name="occurredOn" type="date" max={me?.today} /></Field>
        <Field label="Next follow-up date" hint="Leave blank to clear the reminder."><input name="nextFollowUpOn" type="date" defaultValue={data.nextFollowUpOn || ''} /></Field>
      </>}
      {action === 'product' && <Field label="Product / requirement notes" wide><textarea name="productNotes" rows={7} maxLength={10000} defaultValue={data.productNotes} /></Field>}
      {action === 'discard' && <>
        <div className="wide"><Alert tone="warning">This record will become read-only and leave the stage, payment, and feedback queues. It stays in All sales records and Discarded, with its original dates, payment and feedback state, and history. Nothing is deleted.</Alert></div>
        <Field label="Discard remark *" wide><textarea name="reason" required rows={4} maxLength={10000} placeholder="Why is this sales record being discarded?" /></Field>
      </>}
      {action === 'edit' && <>
        <Field label="Contact"><select name="contactId" value={contactId} onChange={e => setContactId(e.target.value)}><option value="">No contact</option>{contacts.data?.items.map(c => <option value={c.entityId} key={c.entityId}>{c.data.name}</option>)}</select></Field>
        <Field label="Quotation number (optional)"><input name="quotationReference" maxLength={100} defaultValue={data.quotationReference} /></Field>
        <Field label="Product notes" wide><textarea name="productNotes" rows={5} maxLength={10000} defaultValue={data.productNotes} /></Field>
        <Field label="General notes" wide><textarea name="notes" rows={3} maxLength={10000} defaultValue={data.notes} /></Field>
      </>}
    </div>
    {contacts.error && <Alert>{contacts.error}</Alert>}{error && <Alert>{error}</Alert>}
    <div className="form-footer">{action === 'discard'
      ? <button type="submit" className="button danger" disabled={busy}><ArchiveX size={16} />{busy ? 'Discarding...' : 'Discard record'}</button>
      : <SaveButton busy={busy || (action === 'edit' && (contacts.loading || !!contacts.error))}>{action === 'stage' ? 'Mark stage reached' : 'Save changes'}</SaveButton>}</div>
  </TrackedForm>;
}

type RecordPanelProps = {
  row: Revision<SalesRecord>; done: (warning: string | null) => void;
  actions: { busy: boolean; begin: () => boolean; end: () => void };
};

function PaymentPanel({ row, note, onNoteChange, done, actions, spics, spicError }: RecordPanelProps & {
  note: string; onNoteChange: (note: string) => void; spics: SpicTerms[]; spicError?: string;
}) {
  const record = row.data;
  const { save, busy, error, unconfirmed } = useSave<SalesRecord>('record', row.entityId, row.id);
  const closed = currentStage(record) === 'closed';
  const [paidContacts, setPaidContacts] = useState(() => spics.filter(spic => spic.paid).map(spic => spic.contactId));
  const [pendingMode, setPendingMode] = useState<'details' | 'received' | 'undo' | null>(null);
  const allSpicsPaid = spics.every(spic => paidContacts.includes(spic.contactId));
  const spicsChanged = spics.some(spic => spic.paid !== paidContacts.includes(spic.contactId));
  const dirty = note !== record.paymentNote || spicsChanged;
  const locked = busy || actions.busy;
  const persist = async (received: boolean | undefined, form: HTMLFormElement | null) => {
    const mode = received === undefined ? 'details' : received ? 'received' : 'undo';
    if (unconfirmed && pendingMode !== mode) return;
    if (!actions.begin()) return;
    setPendingMode(mode);
    try {
      const result = await save(`/records/${row.entityId}/payment`, {
        received, note, ...(received !== false && record.stageDates.order_received && spics.length && (spicsChanged || received) ? {
          spicPayments: spics.map(spic => ({
            contactId: spic.contactId, percentage: spic.percentage, paid: paidContacts.includes(spic.contactId),
          })),
        } : {}),
      });
      if (result) { if (form) markFormSaved(form); done(result.warning); }
    } finally { actions.end(); }
  };
  if (record.discarded) return <section className="panel payment-panel">
    <div className="section-heading compact"><h2><CircleDollarSign size={20} /> Payment</h2><PaymentBadge data={record} /></div>
    <p className="pre-wrap">{record.paymentNote || 'No payment details.'}</p>
    {record.paymentReceived && <p className="help-text">Received on {formatDate(record.paymentReceivedOn)}.</p>}
    {spics.map(spic => <p key={spic.contactId}>SPIC: {spic.contactName} · {spic.percentage}% · {spic.paid ? `Paid on ${formatDate(spic.paidOn)}` : 'Not paid'}</p>)}
    <p className="help-text">Payment state retained at discard. This record is read-only.</p>
  </section>;
  return <section className="panel payment-panel">
    <div className="section-heading compact"><h2><CircleDollarSign size={20} /> Payment</h2><PaymentBadge data={record} /></div>
    <TrackedForm data-dirty={dirty ? 'true' : 'false'} onSubmit={async event => { event.preventDefault(); await persist(undefined, event.currentTarget); }}>
      <Field label="Payment details"><textarea rows={3} maxLength={10000} value={note} disabled={busy || unconfirmed} onChange={e => onNoteChange(e.target.value)} placeholder="Payment reference or notes (optional)" /></Field>
      {spicError && <Alert>{spicError}</Alert>}
      {spics.length > 0 && <section className="spic-payment" aria-label="SPIC payment">
        <div className="section-heading compact"><h3>SPIC payments</h3><small>{spics.filter(spic => paidContacts.includes(spic.contactId)).length} / {spics.length} confirmed</small></div>
        {spics.map(spic => <CheckCard key={spic.contactId} label={`SPIC paid to ${spic.contactName} (${spic.percentage}%)`}
          checked={paidContacts.includes(spic.contactId)} disabled={locked || unconfirmed || record.paymentReceived || !record.stageDates.order_received}
          onChange={checked => setPaidContacts(current => checked ? [...current, spic.contactId] : current.filter(id => id !== spic.contactId))}>
          <span className="spic-recipient"><strong>{spic.contactName}</strong><span className="badge">{spic.percentage}%</span></span>
          <small className="spic-recipient-meta">
            {spic.contactPhone && <span>{spic.contactPhone}</span>}
            <span>{spic.paidOn ? `Paid on ${formatDate(spic.paidOn)}` : paidContacts.includes(spic.contactId) ? 'SPIC paid' : 'Confirm SPIC paid'}</span>
          </small>
        </CheckCard>)}
      </section>}
      {error && <Alert>{error}</Alert>}
      <div className="form-footer">
        {dirty && <SaveButton busy={busy || actions.busy} disabled={unconfirmed && pendingMode !== 'details'}>Save details</SaveButton>}
        <button type="button" className="button primary" disabled={locked || !record.stageDates.order_received || record.paymentReceived || !!spicError || !allSpicsPaid || (unconfirmed && pendingMode !== 'received')}
          onClick={e => void persist(true, e.currentTarget.form)}><Check size={16} />{busy ? 'Saving...' : 'Received'}</button>
      </div>
      {record.paymentReceived && <p className="help-text">Received on {formatDate(record.paymentReceivedOn)}.</p>}
      {!record.paymentReceived && <p className="help-text">{spics.length ? 'Confirm each SPIC paid, then mark payment Received.' : 'If already delivered, Received also closes the sale.'}</p>}
      {record.paymentReceived && !closed && <button type="button" className="text-button" disabled={busy || actions.busy || (unconfirmed && pendingMode !== 'undo')} onClick={e => void persist(false, e.currentTarget.form)}>Undo received</button>}
    </TrackedForm>
  </section>;
}

function FeedbackPanel({ row, done, actions }: RecordPanelProps) {
  const record = row.data;
  const { save, busy, error } = useSave<SalesRecord>('record', row.entityId, row.id);
  const closed = currentStage(record) === 'closed';
  const persist = async (received: boolean) => {
    if (!actions.begin()) return;
    try {
      const result = await save(`/records/${row.entityId}/feedback`, { received });
      if (result) done(result.warning);
    } finally { actions.end(); }
  };
  return <section className="panel feedback-panel" aria-label="Feedback">
    <div className="section-heading compact"><h2><MessageSquareText size={20} /> Feedback</h2>
      <span className={`badge ${record.feedbackReceived ? 'paid' : 'unpaid'}`}>{record.feedbackReceived ? 'Received' : 'Pending'}</span>
    </div>
    <p className="help-text">{record.feedbackReceived
      ? `Received on ${formatDate(record.feedbackReceivedOn)}.`
      : closed ? 'This sale is closed and awaiting feedback.' : 'Feedback can be marked received after the sales record is closed.'}</p>
    {error && <Alert>{error}</Alert>}
    {!record.discarded && <>
      <div className="form-footer"><button type="button" className="button primary"
        disabled={busy || actions.busy || !closed || !!record.feedbackReceived} onClick={() => void persist(true)}>
        <Check size={16} />{busy ? 'Saving...' : 'Feedback received'}
      </button></div>
      {record.feedbackReceived && <button type="button" className="text-button" disabled={busy || actions.busy} onClick={() => void persist(false)}>Undo feedback received</button>}
      {closed && !record.feedbackReceived && <p className="help-text"><Link to="/view/feedback-pending">View all feedback pending</Link></p>}
    </>}
    {record.discarded && <p className="help-text">Feedback state retained at discard. This record is read-only.</p>}
  </section>;
}

function RecordHistory({ id }: { id: string }) {
  const [offset, setOffset] = useState(0);
  const { data, error, loading } = useResource<Page<SalesRecord>>(`/entities/record/${id}/history?offset=${offset}&limit=10`);
  return <section className="panel details-panel"><div className="section-heading compact"><h2><History size={19} /> Record history</h2><small>Original versions are retained</small></div>
    {error && <Alert>{error}</Alert>}{loading && <Loading />}
    {data?.items.map(row => <details className="history-item" key={row.id}><summary><div className="history-dot" /><div><strong>{row.action.replaceAll('_', ' ')}</strong><small>Recorded {new Date(row.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST · {row.actor}</small>{row.reason && <p>{row.reason}</p>}</div><span>View version</span></summary>
      <div className="history-snapshot"><div><StageBadge record={row.data} /></div>
        <dl>{stages.filter(s => row.data.stageDates[s]).map(s => <div key={s}><dt>{labels[s]}</dt><dd>{formatDate(row.data.stageDates[s])}</dd></div>)}
          {row.data.stageDates.quotation_pending && <div><dt>Quotation pending (earlier workflow)</dt><dd>{formatDate(row.data.stageDates.quotation_pending)}</dd></div>}
          {row.data.stageDates.quotation_sent && <div><dt>Quotation sent (earlier workflow)</dt><dd>{formatDate(row.data.stageDates.quotation_sent)}</dd></div>}
          <div><dt>Quotation number</dt><dd>{row.data.quotationReference || 'Not added'}</dd></div>
          <div><dt>Feedback</dt><dd>{row.data.feedbackReceived ? `Received on ${formatDate(row.data.feedbackReceivedOn)}` : 'Not received'}</dd></div></dl>
        <p className="pre-wrap">{row.data.productNotes}</p><p className="pre-wrap">{row.data.notes}</p>
        {row.data.paymentNote && <p className="pre-wrap">{row.data.paymentNote}</p>}
        {(row.data.spics ?? (row.data.spic ? [row.data.spic] : [])).map(spic => <p key={spic.contactId}>SPIC: {spic.contactName} · {spic.percentage}%{spic.contactPhone ? ` · ${spic.contactPhone}` : ''} · {spic.paid ? `Paid on ${formatDate(spic.paidOn)}` : 'Pending'}</p>)}
        {row.data.discarded && <><p>Discarded on {formatDate(row.data.discardedOn)}</p><p className="pre-wrap">{row.data.discardNote}</p></>}
      </div>
    </details>)}
    {data && data.total > 10 && <div className="pagination"><span>{offset + 1}–{Math.min(offset + 10, data.total)} of {data.total}</span><div><button disabled={!offset} onClick={() => setOffset(offset - 10)}>Previous</button><button disabled={offset + 10 >= data.total} onClick={() => setOffset(offset + 10)}>Next</button></div></div>}
  </section>;
}

export function RecordDetail() {
  const me = useOutletContext<Me>();
  const { id } = useParams();
  const location = useLocation();
  const { data, error, loading } = useResource<RecordWorkspace>(`/records/${id}/detail`);
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState<string | null>(location.state?.notice || null);
  const [paymentDraft, setPaymentDraft] = useState<{ entityId: string; note: string } | null>(null);
  const actionLock = useRef(false);
  const [recordSaving, setRecordSaving] = useState(false);
  const { lastSave } = useContext(RefreshContext);
  const refreshPending = !!data && lastSave?.revision.entityType === 'record' &&
    lastSave.revision.entityId === id && lastSave.revision.id !== data.revision.id &&
    lastSave.revision.parents.includes(data.revision.id);
  const recordBusy = recordSaving || refreshPending;
  const recordActions = {
    busy: recordBusy,
    begin: () => {
      if (actionLock.current || refreshPending) return false;
      actionLock.current = true; setRecordSaving(true); return true;
    },
    end: () => { actionLock.current = false; setRecordSaving(false); },
  };
  const titles = { stage: 'Move to the next stage', correction: 'Correct stage / date', followup: 'Log a follow-up', edit: 'Edit sales record', product: 'Edit product / requirement notes', discard: 'Discard sales record' };
  return <><Back to="/records">All sales records</Back>
    {error && <Alert>{error} <Link to="/conflicts">Review conflicts</Link></Alert>}{loading && <Loading />}
    {data && (() => {
      const row = data.revision;
      const record = row.data;
      const { account, contact, errors } = data.related;
      const current = currentStage(record);
      const next = stages[stages.indexOf(current) + 1];
      return <>
        <PageHeader eyebrow={`SALES RECORD · ${row.entityId.slice(0, 8).toUpperCase()}`} title={account?.data.name || 'Company unavailable'}
          description={account ? account.data.address || 'Location not added' : undefined}
          action={!record.discarded && <div className="actions">
            <button className="button" disabled={recordBusy} onClick={() => setAction('edit')}><Pencil size={15} />Edit details</button>
            <button className="button danger" disabled={recordBusy} onClick={() => {
              if (paymentDraft?.entityId === row.entityId && paymentDraft.note !== record.paymentNote &&
                  !window.confirm('Payment details have unsaved changes. Continue discarding without saving them?')) return;
              setAction('discard');
            }}><ArchiveX size={15} />Discard record</button>
          </div>} />
        {notice && <Alert tone="warning">{notice}</Alert>}
        {record.discarded && <section className="panel details-panel discard-panel" aria-label="Discard details">
          <h2><ArchiveX size={19} />Discarded on {formatDate(record.discardedOn)}</h2>
          <p className="pre-wrap">{record.discardNote}</p><p className="help-text">This record is read-only. Its last sales stage, payment and feedback state, and history are preserved.</p>
        </section>}
        <section className="panel timeline-panel"><div className="section-heading"><div><h2>Your sales journey</h2><p>Green stages are reached. Every step keeps its date.</p></div><StageBadge record={record} /></div>
          <Timeline record={record} />{!record.discarded && <div className="timeline-actions"><button className="text-button muted" disabled={recordBusy} onClick={() => setAction('correction')}><History size={15} />Correct a stage or date</button>
            {next ? <button className="button primary" onClick={() => setAction('stage')} disabled={recordBusy || (next === 'closed' && !record.paymentReceived)}>{labels[next]}<ArrowRight size={17} /></button> : <span className="completed-label"><Check size={17} />Delivered, paid, and closed</span>}</div>}
          {!record.discarded && next === 'dispatched' && record.inventoryTracked && !!record.parts?.length && <p className="closing-note">Dispatch deducts these quantities from stock.</p>}
          {!record.discarded && next === 'closed' && !record.paymentReceived && <p className="closing-note">
            Use Received in the payment box to close this delivered sale.
          </p>}
        </section>
        <div className="record-columns">
          <div><section className="panel details-panel"><h2>Enquiry details</h2><dl className="details-grid">
            <div><dt><Building2 size={14} />Account</dt><dd><Link to={`/accounts/${record.accountId}`}>{account?.data.name || 'View account'}</Link></dd></div>
            <div><dt><CalendarDays size={14} />Lead acquired</dt><dd>{formatDate(record.stageDates.new_lead)}</dd></div>
            <div><dt>Contact person</dt><dd>{contact?.data.name || 'Not selected'}</dd></div><div><dt>Quotation number</dt><dd>{record.quotationReference || 'Not added'}</dd></div>
          </dl>{errors.account && <Alert>{errors.account}</Alert>}{errors.contact && <Alert>{errors.contact}</Alert>}
            <div className="note-block"><div className="note-heading"><h3>Product / requirement notes</h3>
              {!record.discarded && <button className="text-button" disabled={recordBusy} aria-label="Edit product / requirement notes" onClick={() => setAction('product')}><Pencil size={14} />Edit</button>}
            </div><p className="pre-wrap">{record.productNotes || 'No product notes yet.'}</p></div>
            <div className="note-block"><h3>General notes</h3><p className="pre-wrap">{record.notes || 'No general notes yet.'}</p></div>
          </section>
          {me.manufacturingEnabled && <SalesPartsPanel row={row} busy={recordBusy} />}
          <section className="panel details-panel"><div className="section-heading compact"><h2><Clock3 size={19} /> Follow-ups</h2>{!record.discarded && <button className="text-button" disabled={recordBusy} onClick={() => setAction('followup')}><Plus size={15} />Log follow-up</button>}</div>
            <div className="followup-next"><CalendarDays size={18} /><div><small>NEXT FOLLOW-UP</small><strong>{formatDate(record.nextFollowUpOn)}</strong></div></div>
            {!record.followUps.length && <p className="muted">{record.discarded ? 'No follow-up notes were recorded.' : 'Record a conversation or set the next reminder. The sales stage stays unchanged.'}</p>}
            {[...record.followUps].reverse().map(f => <div className="followup-entry" key={f.id}><strong>{formatDate(f.occurredOn)}</strong><p className="pre-wrap">{f.note}</p><small>Entered {formatDate(f.recordedAt)}</small></div>)}
          </section></div>
          <aside><PaymentPanel key={row.id} row={row} actions={recordActions} note={paymentDraft?.entityId === row.entityId ? paymentDraft.note : record.paymentNote}
            spics={data.related.spics ?? record.spics ?? (record.spic ? [record.spic] : [])} spicError={errors.spic}
            onNoteChange={note => setPaymentDraft({ entityId: row.entityId, note })}
            done={warning => { setPaymentDraft(null); setNotice(warning); }} />
            <FeedbackPanel key={`feedback-${row.id}`} row={row} actions={recordActions} done={setNotice} />
            <div className="audit-note"><History size={17} /><span>Last updated {formatDate(row.createdAt)}<br />Creation and later changes are retained in history.</span></div></aside>
        </div>
        <RecordHistory id={id!} />
        {action && !record.discarded && <Modal title={titles[action]} onClose={() => setAction(null)}><ActionForm key={`${action}-${row.id}`} row={row} action={action} done={warning => { if (action === 'discard') setPaymentDraft(null); setAction(null); setNotice(warning); }} /></Modal>}
      </>;
    })()}
  </>;
}
