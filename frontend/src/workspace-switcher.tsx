import { ArrowUpRight, Check, ChevronDown, Factory, Wrench } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Field, Modal } from './components';

export const workspaces = [
  { id: 'sales', permission: 'sales.access', update: 'sales.update', name: 'SalesTrackr', description: 'Sales, customers and collections', to: '/', Icon: ArrowUpRight },
  { id: 'manufacturing', permission: 'product.access', update: 'product.update', name: 'ProductTrackr', description: 'Products, operations and suppliers', to: '/manufacturing', Icon: Factory },
  { id: 'service', permission: 'service.access', update: 'service.update', name: 'ServiceTrackr', description: 'Engineers, service visits and maintenance', to: '/service', Icon: Wrench },
] as const;

type Workspace = typeof workspaces[number]['id'];
export function availableWorkspaces(permissions: string[]) {
  return workspaces.filter(item => permissions.includes(item.permission) || permissions.includes(item.update));
}

export function canOpen(permissions: string[], workspace: Workspace) {
  return availableWorkspaces(permissions).some(item => item.id === workspace);
}

export function DemoIdentity({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const switchTo = (value: string) => {
    document.cookie = `trackr-demo-${location.port}=${value}; Path=/; SameSite=Strict${value ? '' : '; Max-Age=0'}`;
    location.assign('/');
  };
  return <>
    <button className="text-button demo-identity" onClick={() => setOpen(true)}>Switch user · {email}</button>
    {open && <Modal title="Switch demo user" onClose={() => setOpen(false)}>
      <p>Local simulation only. Enter an email assigned in Roles and permissions, or try an unassigned email.</p>
      <form onSubmit={event => {
        event.preventDefault();
        switchTo(String(new FormData(event.currentTarget).get('email')).trim().toLowerCase());
      }}>
        <Field label="Demo email"><input type="email" name="email" required pattern="[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+" /></Field>
        <div className="form-footer">
          <button type="button" className="button" onClick={() => switchTo('')}>Return to owner</button>
          <button className="button primary">Preview access</button>
        </div>
      </form>
    </Modal>}
  </>;
}

export function WorkspaceSwitcher({ current, onSwitch, permissions }: {
  permissions: string[];
  current: Workspace; onSwitch?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const selected = workspaces.find(workspace => workspace.id === current)!;
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    const layout = window.matchMedia('(max-width: 760px)');
    const layoutChanged = () => setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    layout.addEventListener('change', layoutChanged);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      layout.removeEventListener('change', layoutChanged);
    };
  }, [open]);
  return <div className="workspace-switcher" ref={root}>
    <button ref={trigger} className="workspace-switcher-trigger" aria-label="Switch workspace"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <span className={`workspace-selected-icon ${current}`}><selected.Icon size={21} /></span>
      <span><small>WORKSPACE</small><strong>{selected.name}</strong></span>
      <ChevronDown className="workspace-switcher-chevron" size={14} />
    </button>
    {open && <div className="workspace-choices" id={id} role="group" aria-label="Available workspaces">
      <div className="workspace-choice-label">SWITCH WORKSPACE</div>
      {availableWorkspaces(permissions).map(({ id: key, name, description, to, Icon, update }) => <Link key={key} to={to}
        className={key === current ? 'selected' : ''} aria-current={key === current ? 'true' : undefined}
        onClick={() => { setOpen(false); onSwitch?.(); }}>
        <span className={`workspace-choice-icon ${key}`}><Icon size={19} /></span>
        <span><strong>{name}</strong><small>{permissions.includes(update) ? 'Update existing records only' : description}</small></span>
        {key === current && <Check size={16} aria-label="Current workspace" />}
      </Link>)}
    </div>}
  </div>;
}
