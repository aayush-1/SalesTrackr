import { useEffect, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { api, generationHeaders, useFormWorkspace, useSave } from '../api';
import { Alert, Field } from '../components';
import type { Account, Contact, Meta } from '../types';

interface ImportRow {
  sheet: string; row: number; name: string; data: Account | null;
  contact?: Omit<Contact, 'accountId'> | null;
  status: 'ready' | 'duplicate' | 'invalid'; message: string;
}
interface Preview extends Meta { rows: ImportRow[]; counts: { ready: number; duplicate: number; invalid: number } }

export function AccountImport({ onLockChange }: { onLockChange: (locked: boolean) => void }) {
  const workspace = useFormWorkspace();
  const saving = useSave<Account>('account');
  const contactSave = useSave<Contact>('contact');
  const savedAccountId = useRef<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [filename, setFilename] = useState(''), [error, setError] = useState('');
  const [templateFormat, setTemplateFormat] = useState<'json' | 'csv'>('json');
  const [reading, setReading] = useState(false), [importing, setImporting] = useState(false);
  const [completed, setCompleted] = useState(0), [warning, setWarning] = useState('');
  const inFlight = useRef(false), reader = useRef<FileReader | null>(null), request = useRef<AbortController | null>(null);
  const unconfirmed = saving.unconfirmed || contactSave.unconfirmed;
  const pending = importing || unconfirmed;
  const locked = reading || pending;
  const queue = preview?.rows.filter(row => row.status === 'ready') || [];
  useEffect(() => { onLockChange(locked); return () => onLockChange(false); }, [locked, onLockChange]);
  useEffect(() => () => { reader.current?.abort(); request.current?.abort(); }, []);
  useEffect(() => {
    if (!pending) return;
    const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    const navigate = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('a[href]')) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', navigate, true);
    return () => { window.removeEventListener('beforeunload', unload); document.removeEventListener('click', navigate, true); };
  }, [pending]);
  const read = async (file: File) => {
    if (locked) return;
    setPreview(null); setCompleted(0); setWarning(''); setError(''); setFilename(file.name);
    saving.setError('');
    contactSave.setError('');
    savedAccountId.current = null;
    if (!/\.(json|xlsx|csv)$/i.test(file.name) || !file.size || file.size > 5 * 1024 * 1024) {
      setError('Choose a non-empty JSON, Excel .xlsx or CSV file no larger than 5 MB.'); return;
    }
    setReading(true);
    const controller = new AbortController(); request.current = controller;
    try {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const input = new FileReader(); reader.current = input;
        input.onload = () => resolve(String(input.result).split(',')[1]);
        input.onerror = input.onabort = () => reject(new Error('The file could not be read. Select it again.'));
        input.readAsDataURL(file);
      });
      const result = await api<Preview>('/accounts/import/preview', {
        method: 'POST', headers: generationHeaders(workspace), signal: controller.signal,
        body: JSON.stringify({ filename: file.name, contentBase64 }),
      });
      if (!controller.signal.aborted) setPreview(result);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not preview this file.');
    } finally { if (!controller.signal.aborted) setReading(false); }
  };
  const importAccounts = async () => {
    if (inFlight.current || reading || !preview || preview.counts.invalid || warning || completed >= queue.length) return;
    inFlight.current = true; setImporting(true);
    try {
      for (let index = completed; index < queue.length; index++) {
        const row = queue[index];
        if (!savedAccountId.current) {
          const result = await saving.save('/accounts', row.data);
          if (!result) break;
          if (result.warning || !result.complete || result.revisionIsCurrent === false) {
            setWarning([result.warning || 'A saved account needs review.', row.contact && 'Contact not saved; add it manually after review.'].filter(Boolean).join(' '));
            break;
          }
          savedAccountId.current = result.revision.entityId;
        }
        if (row.contact) {
          const result = await contactSave.save('/contacts', { ...row.contact, accountId: savedAccountId.current });
          if (!result) break;
          if (result.warning || !result.complete || result.revisionIsCurrent === false) {
            setWarning(result.warning || 'A saved contact needs review. Resolve conflicts before continuing.');
            break;
          }
        }
        savedAccountId.current = null;
        setCompleted(index + 1);
      }
    } finally { inFlight.current = false; setImporting(false); }
  };
  const template = () => {
    const content = templateFormat === 'json' ? JSON.stringify([{ name: '', country: 'India', state: '', city: '',
      address: '', taxReference: '', notes: '', contactName: '', email: '', phone: '', designation: '' }], null, 2) + '\n'
      : '\ufeffCompany name,Country,State,City,Location / address,GST / tax reference,Account notes,Contact name,Email,Phone,Designation\r\n';
    const url = URL.createObjectURL(new Blob([content], { type: templateFormat === 'json' ? 'application/json' : 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `accounts-template.${templateFormat}`;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <section className="panel details-panel account-import">
    <div className="section-heading"><div><p>Upload JSON, Excel (.xlsx) or CSV. Review before importing.</p></div>
      <div className="import-template-actions"><select aria-label="Template format" disabled={locked} value={templateFormat}
        onChange={event => setTemplateFormat(event.target.value === 'csv' ? 'csv' : 'json')}>
        <option value="json">JSON (recommended)</option><option value="csv">CSV</option>
      </select><button className="button" disabled={locked} onClick={template}><Download size={16} />Download {templateFormat.toUpperCase()} template</button></div></div>
    <p>Only company name is required. Add Contact name, Email, Phone or Designation to create one linked contact.
      Without a contact name, the company name is used. Leave all four blank to skip the contact.</p>
    <Field label="Import file" hint="JSON: array of account objects. Excel/CSV: header row. Up to 5 MB / 2,000 accounts.">
      <input type="file" accept=".json,.xlsx,.csv" disabled={locked} onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (file) void read(file);
      }} /></Field>
    {reading && <p role="status">Reading {filename} and checking existing accounts...</p>}
    {error && <Alert>{error}</Alert>}
    {preview && <>
      <p><strong>{filename}</strong>: {preview.counts.ready} new accounts, {preview.counts.duplicate} duplicates skipped, {preview.counts.invalid} invalid rows.</p>
      <p>{queue.filter(row => row.contact).length} linked contacts included. For spreadsheet lists separated by semicolons,
        the first email and phone are used; the full values stay in account notes.</p>
      <p>Review before importing. Existing accounts are never overwritten. Similar company names should be checked manually.
        If an import stops, already saved accounts remain; retry continues from the stopped row.</p>
      {!!preview.counts.invalid && <Alert>Fix the invalid rows and upload again before importing.</Alert>}
      {saving.error && <Alert>{saving.error} Retry to confirm the same stopped save, or preview the file again if no save is unconfirmed.</Alert>}
      {contactSave.error && <Alert>{queue[completed]?.name}: account saved. {contactSave.error} Retry here to finish the contact without recreating the account.</Alert>}
      {warning && <Alert tone="warning">{warning}</Alert>}
      {pending && <p role="status">Do not leave or reload until this import is confirmed. {unconfirmed && !importing ? 'Retry the stopped save to confirm its result.' : ''}</p>}
      <div className="form-footer"><span role="status">{completed === queue.length && queue.length ? 'Import complete. ' : ''}{completed} of {queue.length} accounts imported.</span>
        <button className="button primary" disabled={reading || importing || !!preview.counts.invalid || !!warning || completed >= queue.length}
          onClick={() => void importAccounts()}><Upload size={16} />{importing ? 'Importing...' : saving.error || contactSave.error || completed ? 'Retry remaining accounts' : `Import ${queue.length} accounts`}</button>
      </div>
      <div className="table-scroll"><table aria-label="Account upload preview"><thead><tr>
        <th>Company</th><th>Country</th><th>Source</th><th>Status</th><th>Imported details</th>
      </tr></thead><tbody>{preview.rows.map((row, index) => <tr key={`${row.sheet}-${row.row}-${index}`}>
        <td>{row.name || 'Company name missing'}</td><td>{row.data?.country || 'Country not recorded'}</td>
        <td>{row.sheet}, row {row.row}</td><td>{row.status === 'ready' ? 'Ready' : row.status === 'duplicate' ? 'Skipped' : 'Invalid'}: {row.message}</td>
        <td><details className="account-import-details"><summary>Review details</summary>
          {row.contact && <p>Contact: {[row.contact.name, row.contact.designation, row.contact.email, row.contact.phone].filter(Boolean).join(' | ')}</p>}
          <p className="pre-wrap">{[row.data?.address, row.data?.city, row.data?.state, row.data?.taxReference, row.data?.notes].filter(Boolean).join('\n\n') || row.message}</p></details></td>
      </tr>)}</tbody></table></div>
    </>}
  </section>;
}
