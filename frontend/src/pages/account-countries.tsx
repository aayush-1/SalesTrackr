import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUpRight, Download, Globe2, MapPin } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, RefreshContext, usePdfDownload } from '../api';
import { Alert, Empty, Field } from '../components';
import type { Account, Page, Revision } from '../types';
import { AccountTable } from './account-table';
import { countryKey, countryName, type CountryCatalog } from './account-country-names';
import { SearchableSelect } from './searchable-select';

export interface AccountCountry { key: string; name: string; count: number }
const AccountWorldMap = lazy(() => import('./account-world-map'));

export function AccountCountries({ paused = false }: { paused?: boolean }) {
  const { version } = useContext(RefreshContext);
  const [rows, setRows] = useState<Revision<Account>[]>([]);
  const [catalog, setCatalog] = useState<CountryCatalog | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState(''), [offset, setOffset] = useState(0);
  const results = useRef<HTMLElement>(null);
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    setLoading(true); setError(''); setRows([]); setOffset(0);
    (async () => {
      const nextCatalog = await api<CountryCatalog>('/accounts/countries', { signal: controller.signal });
      const accounts: Revision<Account>[] = [];
      let total: number | undefined, generation: string | null | undefined;
      do {
        const page = await api<Page<Account>>(`/accounts?offset=${accounts.length}&limit=200`, { signal: controller.signal });
        if (!page.complete) throw new Error('Resolve conflicts and refresh before viewing country totals.');
        if (total !== undefined && (total !== page.total || generation !== page.generation)) {
          throw new Error('Accounts changed while loading countries. Refresh and try again.');
        }
        total = page.total; generation = page.generation;
        accounts.push(...page.items);
        if (!page.items.length && accounts.length < total) throw new Error('The account directory is incomplete. Refresh and retry.');
      } while (accounts.length < total);
      if (new Set(accounts.map(account => account.entityId)).size !== accounts.length) {
        throw new Error('Accounts changed while loading countries. Refresh and try again.');
      }
      if (!controller.signal.aborted) { setCatalog(nextCatalog); setRows(accounts.filter(row => countryKey(row.data.country, nextCatalog) !== 'india')); }
    })().catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not load countries.'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [version, paused]);
  const countries = useMemo(() => {
    const groups = new Map<string, AccountCountry>();
    for (const row of rows) {
      const key = countryKey(row.data.country, catalog);
      const group = groups.get(key) || { key, name: countryName(row.data.country, catalog), count: 0 };
      group.count++; groups.set(key, group);
    }
    return [...groups.values()].sort((left, right) => left.name.localeCompare(right.name));
  }, [rows, catalog]);
  useEffect(() => {
    if (!loading && !error && !paused && selected !== null && !countries.some(country => country.key === selected)) {
      setSelected(null); setSearch(''); setOffset(0);
    }
  }, [countries, loading, error, paused, selected]);
  const unassigned = countries.find(country => !country.key)?.count || 0;
  const total = rows.length - unassigned;
  const countryRows = rows.filter(row => {
    const key = countryKey(row.data.country, catalog);
    return selected === null ? !!key : key === selected;
  });
  const matching = countryRows.filter(row =>
    row.data.name.toLowerCase().includes(search.trim().toLowerCase()));
  const choose = (key: string | null) => { setSelected(key); setOffset(0); setSearch(''); };
  const selectedCountry = countries.find(country => country.key === selected);
  const selectedName = selected === null ? 'All countries' : selectedCountry?.name || 'Selected country';
  const filters = new URLSearchParams({ search, market: selected === '' ? 'unassigned' : 'international',
    country: selected ? selectedName : '' });
  const pdf = usePdfDownload('/accounts/pdf?' + filters, 'accounts.pdf');
  const topCountries = countries.filter(country => country.key && country.count).sort((left, right) => right.count - left.count || left.name.localeCompare(right.name)).slice(0, 5);
  const showAccounts = () => {
    results.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    results.current?.focus({ preventScroll: true });
  };
  return <>
    <section className="country-explorer" aria-label="Global account coverage">
      <div className="country-explorer-heading"><div><span className="eyebrow"><Globe2 size={15} />ACCOUNT REACH</span><h2>Your global footprint.</h2>
        <p>Select a highlighted country or zoom in and drag to move the map.</p></div>
        <div className="country-coverage-stats"><div><strong>{loading || error ? '-' : total}</strong><span>International accounts</span></div>
          <div><strong>{loading || error ? '-' : countries.filter(country => country.key && country.count).length}</strong><span>Country groups</span></div>
          <div><strong>{loading || error ? '-' : unassigned}</strong><span>Country not recorded</span></div></div>
      </div>
      {!loading && !error && <div className="country-selection-controls country-explorer-filters">
        <Field label="Country" hint="Type to filter countries. Accounts without a country are listed separately.">
          <SearchableSelect name="Country" placeholder="Type to find a country..." value={selected === null ? '' : `country:${selected}`} disabled={paused}
            options={[{ value: '', label: `All countries (${total})` }, ...countries.map(country => ({ value: `country:${country.key}`, label: `${country.name} (${country.count})` }))]}
            onChange={value => choose(value ? value.slice('country:'.length) : null)} />
        </Field>
        <Field label="Search country accounts"><input value={search} placeholder="Search companies in this country..." disabled={paused}
          onChange={event => { setSearch(event.target.value); setOffset(0); }} /></Field>
      </div>}
      {!loading && !error && catalog && <div className="country-explorer-body">
        <Suspense fallback={<div className="world-map-loading" role="status">Loading world map...</div>}><AccountWorldMap countries={countries} catalog={catalog} selected={selected} onSelect={choose} /></Suspense>
        <aside className="country-explorer-rail"><span className="country-rail-eyebrow">{selected === null ? 'YOUR LARGEST MARKETS' : 'SELECTED COUNTRY'}</span>
          {selected === null ? <><h3>Where your accounts are.</h3><p>Explore a market to see its companies and open their profiles.</p>
            <div className="country-market-list">{topCountries.map(country => <button key={country.key} onClick={() => choose(country.key)}>
              <span><MapPin size={14} />{country.name}</span><strong>{country.count}</strong><ArrowUpRight size={14} /></button>)}</div>
            {!topCountries.length && <p>No countries recorded yet. Add a country to an account, or use the dropdown for unassigned accounts.</p>}
          </> : <><div className="country-selection-summary" aria-live="polite"><h3>{selectedName}</h3><strong>{countryRows.length}</strong><span>{countryRows.length === 1 ? 'account in this group' : 'accounts in this group'}</span></div>
            <div className="country-company-preview">{countryRows.slice(0, 4).map(row => <Link key={row.entityId} to={`/accounts/${row.entityId}`}><span>{row.data.name}</span><ArrowUpRight size={14} /></Link>)}</div>
            <button className="button country-view-button" onClick={showAccounts}>View accounts <ArrowDown size={15} /></button>
            <button className="country-reset-button" onClick={() => choose(null)}>Back to all countries</button>
          </>}
        </aside>
      </div>}
      {loading && <div className="world-map-loading" role="status">Loading your account countries...</div>}
    </section>
    {error && <Alert>{error}</Alert>}
    {!loading && !error && <>
      <section ref={results} tabIndex={-1} className="country-account-results" aria-label="Country account results">
      <div className="country-results-heading"><h2>{selectedName}</h2><span aria-live="polite">{matching.length} {matching.length === 1 ? 'account' : 'accounts'}</span>
        <button className="button" disabled={paused || pdf.busy || !matching.length} onClick={pdf.download}><Download size={16} />{pdf.busy ? 'Creating PDF...' : 'Create PDF'}</button>
      </div>
      {pdf.error && <Alert>{pdf.error}</Alert>}
      {!!matching.length && <AccountTable rows={matching.slice(offset, offset + 24)} />}
      {!matching.length && <Empty title="No accounts found" text="Choose another country or search, or add accounts using Bulk upload." />}
      <div className="pagination"><span>{matching.length} accounts</span><div>
        <button disabled={!offset} onClick={() => setOffset(offset - 24)}>Previous</button>
        <button disabled={offset + 24 >= matching.length} onClick={() => setOffset(offset + 24)}>Next</button>
      </div></div>
      </section>
    </>}
  </>;
}
