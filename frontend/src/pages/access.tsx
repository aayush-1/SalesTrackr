import { useEffect, useState, type FormEvent } from 'react';
import { LockKeyhole, Plus, UserPlus } from 'lucide-react';
import { api, ApiError } from '../api';
import { Alert, Field, Loading, Modal, SaveButton, TrackedForm } from '../components';
import { availableWorkspaces, workspaces } from '../workspace-switcher';
import '../access.css';

type Role = { id: string; name: string; permissions: string[] };
type User = { email: string; roles: string[] };
type Access = { version: number; owner: string; isOwner: boolean; roles: Role[]; users: User[] };
type Draft = { kind: 'role'; role?: Role } | { kind: 'user'; user?: User };

const admin = { id: 'admin', name: 'Admin', permissions: workspaces.map(item => item.permission) };
const updateHints = {
  sales: 'Edit existing sales records. Accounts, contacts, machines, models and past deliveries are read-only.',
  manufacturing: 'Update existing manufacturing jobs. Products, processes, suppliers and tools are read-only. No manual stock changes.',
  service: 'Edit existing visits and service plans. Engineers and customer details are read-only. No report uploads or withdrawals.',
};
const message = (error: unknown) => error instanceof Error ? error.message : 'Could not update workspace access.';
const normalize = (value: string) => value.trim().toLowerCase();

function Trackrs({ permissions }: { permissions: string[] }) {
  const included = availableWorkspaces(permissions);
  return <div className="access-tags">
    {included.length ? included.map(item => <span key={item.id}>{item.name} · {permissions.includes(item.permission) ? 'Full' : 'Updates only'}</span>) : 'No Trackrs'}
  </div>;
}

export function AccessPanel() {
  const [access, setAccess] = useState<Access | null>(null);
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<Access>('/settings/access', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setAccess(value); })
      .catch(reason => { if (!controller.signal.aborted) setError(message(reason)); });
    return () => controller.abort();
  }, [reload]);

  if (!access) return error ? <Alert>{error} <button className="button" onClick={() => {
    setError(''); setReload(value => value + 1);
  }}>Retry</button></Alert> : <Loading />;

  const { version, owner, isOwner, roles, users } = access;
  const allRoles = [admin, ...roles];
  const assigned = (ids: string[]) => allRoles.filter(role => ids.includes(role.id));
  const effective = (ids: string[]) => assigned(ids).flatMap(role => role.permissions);
  const canManage = (user: User) => normalize(user.email) !== normalize(owner) && (isOwner || !user.roles.includes(admin.id));
  const count = (id: string) => users.filter(user => user.roles.includes(id)).length;
  const open = (next: Draft | null) => {
    setNotice(''); setError(''); setDraft(next);
    setSelected(next?.kind === 'role' ? next.role?.permissions ?? [] : next?.user?.roles ?? []);
  };
  const save = async (changes: Partial<Pick<Access, 'roles' | 'users'>>, success: string) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const updated = await api<Access>('/settings/access', {
        method: 'PUT', body: JSON.stringify({ version, roles, users, ...changes }),
      });
      setAccess(updated); setDraft(null); setNotice(success);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setDraft(null); setAccess(null);
        setError(`${reason.message} Reload access and review the latest assignments before trying again.`);
      } else setError(message(reason));
    } finally { setBusy(false); }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft || busy) return;
    const value = String(new FormData(event.currentTarget).get('identity') ?? '').trim();
    if (draft.kind === 'role') {
      if (!value) return setError('Enter a role name.');
      if (allRoles.some(role => role.id !== draft.role?.id && normalize(role.name) === normalize(value)) || normalize(value) === 'owner')
        return setError('Choose a unique role name. Admin and Owner are reserved.');
      if (!selected.length) return setError('Choose at least one Trackr.');
      if (!draft.role && !globalThis.crypto?.randomUUID) return setError('Creating roles requires HTTPS or localhost.');
      const role = { id: draft.role?.id ?? crypto.randomUUID(), name: value, permissions: selected };
      const next = draft.role ? roles.map(item => item.id === role.id ? role : item) : [...roles, role];
      void save({ roles: next }, `Saved role: ${role.name}.`);
    } else {
      const email = draft.user?.email ?? normalize(value);
      if (normalize(email) === normalize(owner)) return setError('The workspace owner already has permanent access.');
      if (!draft.user && users.some(item => normalize(item.email) === email))
        return setError('This email already has access. Edit the existing assignment instead.');
      if (!selected.length) return setError('Choose at least one role or use Revoke to remove access.');
      if ((!isOwner && selected.includes(admin.id)) || (draft.user && !canManage(draft.user)))
        return setError('Only the owner can manage Admin access.');
      const user = { email, roles: selected };
      const next = draft.user ? users.map(item => item.email === email ? user : item) : [...users, user];
      void save({ users: next }, `Saved access for ${email}.`);
    }
  };
  const choices = isOwner ? allRoles : roles;
  return <div className="access-panel">
    {notice && <Alert tone="success">{notice}</Alert>}
    {error && !draft && <Alert>{error}</Alert>}
    <section className="panel">
      <div className="section-heading">
        <div><h2>Roles</h2><p>Choose which Trackrs each role opens. Changes apply to everyone with that role.</p></div>
        <button className="button" disabled={busy} onClick={() => open({ kind: 'role' })}><Plus size={16} />Create role</button>
      </div>
      {allRoles.map(role => {
        const members = count(role.id);
        return <div className="access-row" key={role.id}>
          <div><strong>{role.name}</strong><small>{members} {members === 1 ? 'user' : 'users'}{members > 0 && role !== admin && ' · Unassign before deleting'}</small></div>
          <Trackrs permissions={role.permissions} />
          {role === admin ? <span className="access-lock"><LockKeyhole size={14} />Built-in role</span> :
            <div className="access-actions">
              <button className="button" aria-label={`Edit role ${role.name}`} disabled={busy} onClick={() => open({ kind: 'role', role })}>Edit</button>
              <button className="button danger" aria-label={`Delete role ${role.name}`} disabled={busy || members > 0} onClick={() => {
                if (window.confirm(`Delete the role “${role.name}”?`))
                  void save({ roles: roles.filter(item => item.id !== role.id) }, `Deleted role: ${role.name}.`);
              }}>Delete</button>
            </div>}
        </div>;
      })}
    </section>
    <section className="panel">
      <div className="section-heading">
        <div><h2>People and effective access</h2>
          <p>Each Google account gets the combined access of its roles. Only the owner can grant Admin or manage admins.</p>
          {!isOwner && !roles.length && <p>Create a role before adding people.</p>}
        </div>
        <button className="button primary" disabled={busy || (!isOwner && !roles.length)} onClick={() => open({ kind: 'user' })}>
          <UserPlus size={16} />Add user
        </button>
      </div>
      <div className="access-row access-owner">
        <div><strong>{owner}</strong><small>Owner</small></div>
        <Trackrs permissions={admin.permissions} />
        <span className="access-lock"><LockKeyhole size={14} />Protected</span>
      </div>
      {users.map(user => <div className="access-row" key={user.email}>
        <div><strong>{user.email}</strong><small>{assigned(user.roles).map(role => role.name).join(' · ')}</small></div>
        <Trackrs permissions={effective(user.roles)} />
        {canManage(user) ? <div className="access-actions">
          <button className="button" disabled={busy} aria-label={`Edit roles for ${user.email}`} onClick={() => open({ kind: 'user', user })}>Edit</button>
          <button className="button danger" disabled={busy} aria-label={`Revoke access for ${user.email}`} onClick={() => {
            if (window.confirm(`Revoke all workspace access for ${user.email}?`))
              void save({ users: users.filter(item => item.email !== user.email) }, `Revoked access for ${user.email}.`);
          }}>Revoke</button>
        </div> : <span className="access-lock"><LockKeyhole size={14} />Owner only</span>}
      </div>)}
    </section>
    {draft && <Modal title={draft.kind === 'role' ? (draft.role ? 'Edit role' : 'Create role') : (draft.user ? 'Edit user roles' : 'Add user')}
      closeDisabled={busy} onClose={() => open(null)}>
      <TrackedForm onSubmit={submit}>
        {draft.kind === 'role' ? <Field label="Role name">
          <input name="identity" required disabled={busy} defaultValue={draft.role?.name} placeholder="e.g. Field service" />
        </Field> : <Field label="Google email">
          <input name="identity" type="email" required disabled={busy} readOnly={!!draft.user} defaultValue={draft.user?.email} placeholder="name@example.com" />
        </Field>}
        {draft.kind === 'role' ? <>
          {workspaces.map(({ id, name, permission, update }) => <Field key={id} label={name}
            hint={selected.includes(update) ? updateHints[id] : undefined}>
            <select disabled={busy} value={selected.find(key => key === permission || key === update) ?? ''}
              onChange={event => {
                const other = selected.filter(key => key !== permission && key !== update);
                setSelected(event.target.value ? [...other, event.target.value] : other);
              }}>
              <option value="">No access</option>
              <option value={update}>Update existing records only</option>
              <option value={permission}>Create and update (full access)</option>
            </select>
          </Field>)}
          <p className="help-text">Updates only prevents creation. Full access from another role takes precedence for that Trackr.</p>
        </> : <fieldset className="model-choices access-choices" disabled={busy}>
          <legend>Roles (select one or more)</legend>
          {choices.map(choice => <label key={choice.id}>
            <input type="checkbox" checked={selected.includes(choice.id)} onChange={event =>
              setSelected(event.target.checked ? [...selected, choice.id] : selected.filter(id => id !== choice.id))} />
            {choice.name}
          </label>)}
        </fieldset>}
        {draft.kind === 'user' && <div aria-live="polite">
          <strong>Effective access</strong>
          <Trackrs permissions={effective(selected)} />
          {selected.includes(admin.id) && <Alert tone="warning">Admin grants access to all Trackrs and workspace settings.</Alert>}
        </div>}
        {error && <Alert>{error}</Alert>}
        <div className="form-footer">
          <button className="button" type="button" disabled={busy} onClick={() => open(null)}>Cancel</button>
          <SaveButton busy={busy}>{draft.kind === 'role' ? 'Save role' : 'Save access'}</SaveButton>
        </div>
      </TrackedForm>
    </Modal>}
  </div>;
}
