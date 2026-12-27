import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { Account, Revision } from '../types';

export function accountAddress(account: Account) {
  return [account.address, [account.city, account.state, account.country].filter(Boolean).join(', ')].filter(Boolean).join('\n');
}

export function AccountTable({ rows }: { rows: Revision<Account>[] }) {
  return <section className="panel"><div className="table-scroll"><table aria-label="Accounts" className="account-list"><thead><tr>
    <th>Company</th><th>Location / address</th><th>GST / tax reference</th><th><span className="sr-only">Open account</span></th>
  </tr></thead><tbody>{rows.map(row => <tr key={row.entityId}>
    <td><Link className="record-title" to={`/accounts/${row.entityId}`}>{row.data.name}</Link></td>
    <td className="account-location pre-wrap">{accountAddress(row.data) || 'Location not added'}</td><td>{row.data.taxReference || 'Not added'}</td>
    <td><Link className="icon-button" aria-label={`Open ${row.data.name}`} to={`/accounts/${row.entityId}`}><ChevronRight size={18} /></Link></td>
  </tr>)}</tbody></table></div></section>;
}
