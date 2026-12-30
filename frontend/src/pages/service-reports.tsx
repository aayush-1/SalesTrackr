import { useContext, useRef, useState } from 'react';
import { api, ApiError, fetchApi, generationHeaders, RefreshContext, useFormWorkspace, useResource, useSave } from '../api';
import { Alert, Field, Loading, Modal, SaveButton, TrackedForm, markFormSaved } from '../components';
import { useOutletContext } from 'react-router-dom';
import type { Me, Page, Revision, Save } from '../types';
import { formatDate } from '../types';
import type { ServiceAttachment, ServiceRecord, ServiceUpload } from '../service-types';
import { ServicePagination } from './services';

export function ServiceReports({ row }: { row: Revision<ServiceRecord> }) {
  const fullAccess = useOutletContext<Me>().permissions.includes('service.access');
  const base = `/service-records/${row.entityId}`;
  const [withdrawn, setWithdrawn] = useState(false), [offset, setOffset] = useState(0);
  const reports = useResource<Page<ServiceAttachment>>(`${base}/attachments?includeWithdrawn=${withdrawn}&offset=${offset}`);
  const pending = useResource<{ items: ServiceUpload[] }>(`${base}/uploads`);
  const [file, setFile] = useState<File | null>(null), [busy, setBusy] = useState(''), [error, setError] = useState('');
  const [withdrawing, setWithdrawing] = useState<Revision<ServiceAttachment> | null>(null);
  const workspace = useFormWorkspace(), { refresh } = useContext(RefreshContext);
  const ticket = useRef<{ body: object; operation?: ServiceUpload } | null>(null);
  const inFlight = useRef(false);
  const baseRevision = useRef(row.id), input = useRef<HTMLInputElement>(null);
  const upload = async () => {
    if (!file || inFlight.current) return;
    inFlight.current = true; setBusy('Preparing report...'); setError('');
    try {
      const headers = generationHeaders(workspace);
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(value => value.toString(16).padStart(2, '0')).join('');
      if (!ticket.current) {
        const operation = pending.data?.items.find(value => value.name === file.name.trim() && value.size === file.size && value.sha256 === sha256);
        ticket.current = { operation, body: { writeId: operation?.id || crypto.randomUUID().replaceAll('-', ''), entityId: row.entityId,
          baseRevision: baseRevision.current, data: { name: file.name.trim(), size: file.size, sha256 } } };
      }
      if (!ticket.current.operation) {
        const result = await api<{ operation: ServiceUpload; saved: Save<ServiceRecord> }>(`${base}/uploads`, { method: 'POST', headers, body: JSON.stringify(ticket.current.body) });
        ticket.current.operation = result.operation;
        baseRevision.current = result.saved.revision.id;
      }
      setBusy('Uploading and confirming report...');
      const result = await api<Save<ServiceAttachment>>(`${base}/uploads/${ticket.current.operation.id}/content`, {
        method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: file,
      });
      ticket.current = null; setFile(null); refresh(result);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status < 500) {
        ticket.current = null; setFile(null);
        if (input.current) input.current.value = '';
      }
      setError(reason instanceof Error ? reason.message : 'Upload failed. Retry the same report.');
    } finally { setBusy(''); inFlight.current = false; }
  };
  const download = async (attachment: Revision<ServiceAttachment>) => {
    setError('');
    try {
      const response = await fetchApi(`${base}/attachments/${attachment.entityId}/download`);
      if (!response.ok) throw new Error((await response.json()).error?.message || 'Download unavailable.');
      if (!response.headers.get('Content-Disposition')?.startsWith('attachment;')) throw new Error('Sign in again before downloading.');
      const url = URL.createObjectURL(await response.blob()), anchor = document.createElement('a');
      anchor.href = url; anchor.download = attachment.data.storedName; document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Download failed.'); }
  };
  return <section className="panel details-panel"><h2>Service reports</h2><p>20 MB limit</p>
    {fullAccess && !row.data.discarded && <TrackedForm onSubmit={event => { event.preventDefault(); void upload(); }}>
      <Field label="Upload service report" hint="The first prepared upload fixes this record's machine, even while the upload is pending."><input ref={input} type="file" accept=".pdf,.jpg,.jpeg,.png,.docx,.xlsx" disabled={!!busy || !!ticket.current} onChange={event => {
        const selected = event.target.files?.[0]; setError(''); setFile(null);
        if (selected && (!/\.(pdf|jpe?g|png|docx|xlsx)$/i.test(selected.name) || selected.size > 20 * 1024 * 1024 || !selected.size)) {
          setError('Choose a supported, non-empty report within the 20 MB limit.'); return;
        }
        setFile(selected || null);
      }} /></Field>
      <div className="form-footer"><button className="button primary" disabled={!file || !!busy || pending.loading || !!pending.error}>{busy || (ticket.current ? 'Retry same upload' : 'Upload report')}</button></div>
      {busy && <div role="status"><progress aria-label="Report upload progress" /> {busy}</div>}
      {!!pending.data?.items.length && <Alert tone="warning">Unconfirmed uploads: {pending.data.items.map(value => value.name).join(', ')}. Select the same file to resume; do not rename it.</Alert>}
      {ticket.current && !busy && <p>Keep the original file selected and retry to confirm the same upload. No Drive file is deleted.</p>}
    </TrackedForm>}
    {(error || reports.error || pending.error) && <Alert>{error || reports.error || pending.error}</Alert>}
    <label className="service-checkbox"><input type="checkbox" checked={withdrawn} onChange={e => { setWithdrawn(e.target.checked); setOffset(0); }} />Show withdrawn reports</label>
    {reports.loading && <Loading />}{reports.data && <>{!reports.data.total ? <p>No reports attached.</p> : <div className="table-scroll"><table aria-label="Service reports"><thead><tr><th>Report</th><th>Uploaded</th><th>Status</th><th>Actions</th></tr></thead><tbody>{reports.data.items.map(attachment => <tr key={attachment.entityId}>
      <td><strong>{attachment.data.originalName}</strong><details><summary>Saved file location</summary><p>{attachment.data.storedName}</p><p>Path at upload: {attachment.data.pathAtUpload}</p><p>{(attachment.data.sizeBytes / 1024).toFixed(1)} KiB</p></details></td>
      <td>{formatDate(attachment.data.uploadedAt)}<small className="cell-sub">{attachment.data.uploadedBy}</small></td><td>{attachment.data.active ? 'Attached' : `Withdrawn: ${attachment.data.withdrawalReason}`}</td>
      <td><div className="actions"><button className="text-button" onClick={() => void download(attachment)}>Download {attachment.data.originalName}</button>
        {attachment.data.driveUrl && <a href={attachment.data.driveUrl} target="_blank" rel="noreferrer">Open in Drive</a>}{attachment.data.folderUrl && <a href={attachment.data.folderUrl} target="_blank" rel="noreferrer">Open folder</a>}
        {fullAccess && attachment.data.active && !row.data.discarded && <button className="text-button" disabled={!!busy} onClick={() => setWithdrawing(attachment)}>Withdraw</button>}</div></td>
    </tr>)}</tbody></table></div>}<ServicePagination offset={offset} total={reports.data.total} change={setOffset} /></>}
    {withdrawing && <WithdrawReport row={withdrawing} close={() => setWithdrawing(null)} />}
  </section>;
}
function WithdrawReport({ row, close }: { row: Revision<ServiceAttachment>; close: () => void }) {
  const save = useSave<ServiceAttachment>('service_attachment', row.entityId, row.id);
  return <Modal title="Withdraw report link" onClose={close}><TrackedForm onSubmit={async event => {
    event.preventDefault(); const form = event.currentTarget;
    const result = await save.save(`/service-records/${row.data.serviceRecordId}/attachments/${row.entityId}/withdraw`, { reason: new FormData(form).get('reason') });
    if (result) { markFormSaved(form); close(); }
  }}><p>The report remains in Drive and in revision history.</p><Field label="Withdrawal reason *"><textarea name="reason" required maxLength={10000} /></Field>
    {save.error && <Alert>{save.error}</Alert>}<div className="form-footer"><SaveButton busy={save.busy}>Withdraw report</SaveButton></div></TrackedForm></Modal>;
}
