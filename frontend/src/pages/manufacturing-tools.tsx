import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Edit3, Plus, RefreshCw, Search } from 'lucide-react';
import { Alert, Empty, Field, Loading, markFormSaved, Modal, PageHeader, SaveButton, TrackedForm } from '../components';
import { useManufacturing, useManufacturingResource, useManufacturingSave } from '../manufacturing-api';
import type { ManufacturingTool, ToolCategory, ToolInventory, ToolSnapshot } from '../manufacturing-types';

export const toolCategories: Record<ToolCategory, string> = { gauge: 'Gauge', fixture: 'Fixture', die: 'Die', other: 'Other' };

export function ToolList({ tools, returned = [] }: { tools: ToolSnapshot[]; returned?: string[] }) {
  if (!tools.length) return null;
  return <ul className="bt-tool-list">{tools.map(tool => <li key={tool.id}>
    <strong>{tool.code}</strong> · {tool.name} <span className="muted">({toolCategories[tool.category]})</span>
    {returned.includes(tool.id) && <span className="bt-primary"> · Collected</span>}
    {tool.specifications && <span className="cell-sub bt-text">{tool.specifications}</span>}
  </li>)}</ul>;
}

function ToolEditor({ tool, onClose }: { tool?: ManufacturingTool; onClose: () => void }) {
  const [name, setName] = useState(tool?.name || '');
  const [code, setCode] = useState(tool?.code || '');
  const [category, setCategory] = useState<ToolCategory>(tool?.category || 'gauge');
  const [specifications, setSpecifications] = useState(tool?.specifications || '');
  const save = useManufacturingSave();
  const locked = save.busy || save.unconfirmed;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget; form.dataset.dirty = 'true';
    const result = save.unconfirmed ? await save.retry() : await save.save(tool ? `/tools/${tool.id}` : '/tools', {
      name, code, category, specifications,
    }, tool?.version ?? null, tool?.id, tool ? 'PUT' : 'POST');
    if (result) { markFormSaved(form); onClose(); }
  };
  return <Modal title={tool ? 'Edit tool' : 'New tool'} onClose={() => { if (!locked) onClose(); }}>
    <TrackedForm onSubmit={submit}>{save.error && <Alert>{save.error}</Alert>}
      <div className="form-grid">
        <Field label="Tool ID" hint={tool ? 'The ID stays fixed to protect tracking history.' : 'Unique across the inventory. Register each physical item separately.'}>
          <input required maxLength={200} value={code} disabled={!!tool || locked} placeholder="e.g. GA-001, FX-012 or DI-003" onChange={event => setCode(event.target.value)} />
        </Field>
        <Field label="Type"><select value={category} disabled={!!tool || locked} onChange={event => setCategory(event.target.value as ToolCategory)}>
          {Object.entries(toolCategories).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select></Field>
        <Field label="Tool name" wide><input required maxLength={200} value={name} disabled={locked} placeholder="e.g. 25 mm plug gauge" onChange={event => setName(event.target.value)} /></Field>
        <Field label="Specifications / description" wide><textarea rows={4} maxLength={10000} value={specifications} disabled={locked}
          placeholder="Size, tolerance, drawing number, serial number, or details of another tool type..." onChange={event => setSpecifications(event.target.value)} /></Field>
      </div>
      <p className="muted">Tools start as available in-house. They are issued when a manufacturing operation starts and collected before it finishes.</p>
      <div className="form-actions"><SaveButton busy={save.busy}>{save.unconfirmed ? 'Retry same save' : tool ? 'Save changes' : 'Create tool'}</SaveButton></div>
    </TrackedForm>
  </Modal>;
}

export function ToolsInventoryPage() {
  const [search, setSearch] = useState(''), [category, setCategory] = useState(''), [location, setLocation] = useState('');
  const [offset, setOffset] = useState(0);
  const [editor, setEditor] = useState<{ tool?: ManufacturingTool } | null>(null);
  const { refresh, meta } = useManufacturing();
  const fullAccess = meta.permissions.includes('product.access');
  const query = new URLSearchParams({ search, offset: String(offset), limit: '50', ...(category ? { category } : {}), ...(location ? { location } : {}) });
  const resource = useManufacturingResource<ToolInventory>(`/tools?${query}`);
  const counts = resource.data?.counts;
  return <>
    <PageHeader eyebrow="PRODUCTTRACKR / TOOLS" title="Tools inventory" description="Gauges, fixtures, dies, and other tools. Know what you own, what is available, and which supplier has each item."
      action={fullAccess && <button className="button primary" onClick={() => setEditor({})}><Plus size={16} />New tool</button>} />
    <div className="stats bt-tool-stats">{[
      ['Total tools', counts?.total], ['Available in-house', counts?.available], ['With suppliers', counts?.withVendor],
    ].map(([label, count]) => <div className="stat-card" key={label}><div className="stat-top">{label}</div><strong>{resource.loading ? '...' : count ?? '—'}</strong></div>)}</div>
    <section className="panel bt-directory" aria-label="Tool inventory">
      <div className="bt-toolbar"><label className="search"><Search size={17} /><input aria-label="Search tools" maxLength={200} placeholder="ID, name, specifications, supplier, product or operation..." value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} /></label>
        <button className="icon-button" aria-label="Refresh tools" onClick={refresh}><RefreshCw size={17} /></button></div>
      <div className="bt-record-filters">
        <select aria-label="Filter tools by type" value={category} onChange={event => { setCategory(event.target.value); setOffset(0); }}>
          <option value="">All types</option>{Object.entries(toolCategories).map(([key, title]) => <option key={key} value={key}>{title}{counts ? ` (${counts[key as ToolCategory]})` : ''}</option>)}
        </select>
        <select aria-label="Filter tools by location" value={location} onChange={event => { setLocation(event.target.value); setOffset(0); }}>
          <option value="">All locations</option><option value="available">Available in-house</option><option value="vendor">With suppliers</option>
        </select>
      </div>
      {resource.error && <Alert>{resource.error}</Alert>}
      {resource.loading ? <Loading /> : resource.data && (resource.data.items.length ? <div className="table-scroll"><table><thead><tr>
        <th>Tool ID / name</th><th>Type</th><th>Specifications</th><th>Location / supplier</th><th>Product / operation</th><th>Manufacturing record</th>{fullAccess && <th><span className="sr-only">Edit</span></th>}
      </tr></thead><tbody>{resource.data.items.map(tool => <tr key={tool.id}>
        <td><strong className="record-title">{tool.code}</strong><span className="cell-sub">{tool.name}</span></td><td>{toolCategories[tool.category]}</td>
        <td><span className="bt-text">{tool.specifications || 'Not added'}</span></td>
        <td>{tool.checkout ? <><span className="bt-record-status in_progress">With supplier</span><Link className="cell-sub" to={`/manufacturing/suppliers/${tool.checkout.supplierId}`}>{tool.checkout.supplierName}</Link></> : <span className="bt-record-status completed">Available in-house</span>}</td>
        <td>{tool.checkout ? <><Link to={`/manufacturing/products/${tool.checkout.productId}`}>{tool.checkout.productName}</Link><span className="cell-sub">{tool.checkout.operationName}</span></> : '—'}</td>
        <td>{tool.checkout ? <><Link to={`/manufacturing/records/${tool.checkout.recordId}`}>{tool.checkout.recordNumber}</Link><span className="cell-sub">Issued {tool.checkout.assignedOn}</span></> : '—'}</td>
        {fullAccess && <td><button className="icon-button" aria-label={`Edit tool ${tool.code}`} title={tool.checkout ? 'Collect the tool before editing.' : 'Edit tool'} disabled={!!tool.checkout} onClick={() => setEditor({ tool })}><Edit3 size={16} /></button></td>}
      </tr>)}</tbody></table></div> : <Empty title={search || category || location ? 'No tools match' : 'No tools yet'} text={search || category || location ? 'Try another search or filter.' : fullAccess ? 'Register each physical gauge, fixture, die, or other tool with its own ID, then select it on a product operation.' : 'Registered tools will appear here.'} />)}
      {resource.data && <div className="bt-pagination"><span>{resource.data.total} tools in this view</span><div>
        <button className="icon-button" aria-label="Previous tools page" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}><ChevronLeft size={17} /></button>
        <button className="icon-button" aria-label="Next tools page" disabled={offset + 50 >= resource.data.total} onClick={() => setOffset(offset + 50)}><ChevronRight size={17} /></button>
      </div></div>}
    </section>
    {fullAccess && editor && <ToolEditor tool={editor.tool} onClose={() => setEditor(null)} />}
  </>;
}
