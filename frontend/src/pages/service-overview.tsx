import { ArchiveX, ArrowUpRight, CheckCheck, ClipboardList, Leaf, Plus } from 'lucide-react';
import { Link, useOutletContext } from 'react-router-dom';
import { useResource } from '../api';
import { Alert, Completeness, Loading, PageHeader } from '../components';
import type { ServiceView } from '../service-types';
import type { Dashboard, Me } from '../types';
import { ServiceGate } from './services';

export function ServiceOverviewPage() {
  return <ServiceGate><ServiceOverview /></ServiceGate>;
}

function ServiceOverview() {
  const fullAccess = useOutletContext<Me>().permissions.includes('service.access');
  const { data, error, loading } = useResource<Dashboard>('/service-records/summary');
  const cards: readonly [ServiceView, string, typeof Leaf, string, string][] = [
    ['leads', 'New service leads', Leaf, 'teal', 'Service enquiries waiting to start'],
    ['in-progress', 'Services in progress', ClipboardList, 'orange', 'Visits currently being worked on'],
    ['completed', 'Completed services', CheckCheck, 'blue', 'Finished visits and service reports'],
    ['discarded', 'Discarded services', ArchiveX, 'purple', 'Set aside with history retained'],
  ];
  return <>
    <PageHeader eyebrow="SERVICETRACKR / OVERVIEW" title="Service overview"
      description="Your engineers, customer visits and next service plans in one place."
      action={fullAccess && <Link className="button primary" to="/service/records/new"><Plus size={17} />New service record</Link>} />
    <section aria-labelledby="service-overview-heading">
      <div className="section-heading"><div><h2 id="service-overview-heading">Your service pipeline</h2><p>Current service status counts across all dates.</p></div></div>
      {error && <Alert>{error}</Alert>}{loading && <Loading />}
      {data && <><Completeness meta={data} /><div className="stats">{cards.map(([key, label, Icon, color, hint]) =>
        <Link to={`/service/records/view/${key}`} key={key} className="stat-card"><div className="stat-top"><span>{label}</span><div className={`stat-icon ${color}`}><Icon size={20} /></div></div>
          <strong>{data.counts[key]}</strong><div className="stat-bottom">{hint}<ArrowUpRight size={16} /></div></Link>)}</div></>}
    </section>
  </>;
}
