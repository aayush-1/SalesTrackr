import { useState } from 'react';
import type { FormEvent } from 'react';
import { Alert, Field, markFormSaved, Modal, SaveButton, TrackedForm } from '../components';
import { SearchableSelect } from './searchable-select';
import { useManufacturingDirectory, useManufacturingSave } from '../manufacturing-api';
import type { ProductOperation, Supplier, SupplierAssignment } from '../manufacturing-types';

export function AssignmentEditor({ step, assignment, onClose }: { step: ProductOperation; assignment?: SupplierAssignment; onClose: () => void }) {
  const suppliers = useManufacturingDirectory('suppliers');
  const [supplierId, setSupplier] = useState(assignment?.supplierId || '');
  const [contactId, setContact] = useState(assignment?.contactId || '');
  const [notes, setNotes] = useState(assignment?.notes || '');
  const supplier = suppliers.items.find(p => p.id === supplierId) as Supplier | undefined;
  const contacts = useManufacturingDirectory(supplier?.type === 'company' ? 'contacts' : null, `&supplierId=${supplierId}`);
  const save = useManufacturingSave();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget; form.dataset.dirty = 'true';
    const result = await save.save(`/steps/${step.id}/assignments${assignment ? `/${assignment.id}` : ''}`, { supplierId, contactId: contactId || null, notes }, step.version, assignment?.id, assignment ? 'PUT' : 'POST');
    if (result) { markFormSaved(form); onClose(); }
  };
  return <Modal title={assignment ? 'Edit supplier assignment' : 'Assign manufacturing supplier'} onClose={() => { if (!save.busy && !save.unconfirmed) onClose(); }}>
    <TrackedForm onSubmit={submit}>{(save.error || suppliers.error || contacts.error) && <Alert>{save.error || suppliers.error || contacts.error}</Alert>}
      <div className="form-grid">
      <Field label="Manufacturing supplier" wide>
        <SearchableSelect name="Supplier" required placeholder="Search suppliers"
          disabled={!!assignment || suppliers.loading || save.busy || save.unconfirmed}
          value={supplierId} onChange={id => { setSupplier(id); setContact(''); }}
          options={(suppliers.items as Supplier[]).map(p => ({
            value: p.id, label: p.name + (p.type === 'individual' ? ' (individual)' : p.relationship === 'internal' ? ' (in-house)' : ''),
          }))} />
      </Field>
      {supplier?.type === 'company' && <Field label="Company contact (optional)" wide><select value={contactId} disabled={contacts.loading || save.busy || save.unconfirmed} onChange={e => setContact(e.target.value)}>
        <option value="">No contact selected</option>{contacts.items.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></Field>}
      {supplier?.type === 'individual' && <p className="muted">Independent individual · {[supplier.email, supplier.phone].filter(Boolean).join(' · ') || 'Contact details can be added in Suppliers.'}</p>}
      <Field label="Assignment notes" wide><textarea rows={3} maxLength={10000} value={notes} disabled={save.busy || save.unconfirmed} onChange={e => setNotes(e.target.value)} /></Field></div>
      <p className="muted">{step.removedAt ? 'This supplier choice is retained for existing records only. It does not add the operation back to the product.' : 'This is an actual assignment, not a possible supplier. The first assigned supplier becomes primary automatically.'}</p>
      <div className="form-actions"><SaveButton busy={save.busy} disabled={!supplierId || suppliers.loading || contacts.loading || !!suppliers.error || !!contacts.error}>{save.unconfirmed ? 'Retry same save' : assignment ? 'Save changes' : 'Assign supplier'}</SaveButton></div>
    </TrackedForm>
  </Modal>;
}
