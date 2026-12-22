import type { Website, WebsiteType } from '../api';

const typeLabels: Record<WebsiteType, string> = { static: 'Static', php: 'PHP', node: 'Node.js', nextjs: 'Next.js' };

function StatusBadge({ status }: { status: string }) {
  const color = status === 'running' ? 'success' : status === 'disabled' ? 'secondary' : status === 'failed' || status === 'unhealthy' ? 'danger' : 'primary';
  return <span className={`badge text-bg-${color}`}>{status}</span>;
}

export function WebsitesTable({ sites, allCount, onSelect }: { sites: Website[]; allCount: number; onSelect: (site: Website) => void }) {
  if (sites.length === 0) return <div className="text-center border rounded-3 bg-body p-5"><h2 className="h6">{allCount ? 'No matching websites' : 'No websites yet'}</h2><p className="text-body-secondary mb-0">{allCount ? 'Change the search to see other websites.' : 'Create a website to configure its domain and runtime.'}</p></div>;
  return <div className="table-responsive"><table className="table table-hover align-middle mb-0"><thead><tr><th scope="col">Website</th><th scope="col">Domain</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead><tbody>{sites.map((site) => <tr key={site.id}><td><button type="button" className="btn btn-link link-body-emphasis text-decoration-none fw-semibold p-0" onClick={() => onSelect(site)}>{site.name}</button></td><td>{site.domains[0]}</td><td>{typeLabels[site.type]}</td><td><StatusBadge status={site.status} /></td><td>{new Date(site.updatedAt).toLocaleDateString()}</td></tr>)}</tbody></table></div>;
}
