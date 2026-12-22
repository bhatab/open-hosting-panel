import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, LogOut, Plus, RefreshCw, Search } from 'lucide-react';
import { api, apiPatch, apiPost, setCsrfToken, uploadInChunks, type Website, type WebsiteType } from './api';
import { AuthScreen } from './components/AuthScreen';
import { WebsitesTable } from './components/WebsitesTable';

type Session = { setupComplete: boolean; authenticated: boolean; csrfToken: string | null };
type RuntimeCapabilities = Record<WebsiteType, boolean> & { directHttps: boolean; mariadb: boolean };
type AppSection = 'websites' | 'databases' | 'settings';
type ManagedDatabase = { websiteId?: string; websiteName?: string; domain?: string; name: string; username: string; host: string; createdAt?: string };

const typeLabels: Record<WebsiteType, string> = {
  static: 'Static',
  php: 'PHP',
  node: 'Node.js',
  nextjs: 'Next.js',
};

function notifyError(error: unknown) {
  window.dispatchEvent(new CustomEvent('morrow-notice', { detail: { tone: 'danger', message: error instanceof Error ? error.message : 'Please try again.' } }));
}

export function App() {
  const [colorScheme, setColorScheme] = useState<'light' | 'dark'>(() => localStorage.getItem('morrow-theme') === 'dark' ? 'dark' : 'light');
  const [notice, setNotice] = useState<{ tone: string; message: string } | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [websites, setWebsites] = useState<Website[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeCapabilities>({ static: true, php: false, node: false, nextjs: false, directHttps: false, mariadb: false });
  const [selected, setSelected] = useState<Website | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteCandidate, setDeleteCandidate] = useState<Website | null>(null);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [section, setSection] = useState<AppSection>('websites');
  const [websiteTab, setWebsiteTab] = useState<string | null>('overview');

  useEffect(() => { document.documentElement.dataset.bsTheme = colorScheme; localStorage.setItem('morrow-theme', colorScheme); }, [colorScheme]);
  useEffect(() => {
    const handler = (event: Event) => setNotice((event as CustomEvent<{ tone: string; message: string }>).detail);
    window.addEventListener('morrow-notice', handler);
    return () => window.removeEventListener('morrow-notice', handler);
  }, []);

  async function refreshSession() {
    try {
      const value = await api<Session>('/api/auth/session');
      setSession(value);
      setCsrfToken(value.csrfToken);
    } catch (error) {
      notifyError(error);
    } finally {
      setLoading(false);
    }
  }

  async function refreshWebsites() {
    try {
      const result = await api<Website[]>('/api/websites');
      setWebsites(result);
      if (selected) setSelected(result.find((item) => item.id === selected.id) ?? null);
    } catch (error) {
      notifyError(error);
    }
  }

  async function refreshConfig() {
    try {
      const result = await api<{ runtimes: RuntimeCapabilities }>('/api/config');
      setRuntimes(result.runtimes);
    } catch (error) {
      notifyError(error);
    }
  }

  useEffect(() => { void refreshSession(); }, []);
  useEffect(() => {
    if (session?.authenticated) {
      void refreshWebsites();
      void refreshConfig();
    }
  }, [session?.authenticated]);

  async function authenticate(username: string, password: string, setup: boolean) {
    setBusy(true);
    try {
      const result = await apiPost<{ csrfToken: string }>(setup ? '/api/auth/setup' : '/api/auth/login', { username, password });
      setCsrfToken(result.csrfToken);
      setSession({ setupComplete: true, authenticated: true, csrfToken: result.csrfToken });
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    try {
      await apiPost('/api/auth/logout');
      setCsrfToken(null);
      setSession((current) => current ? { ...current, authenticated: false, csrfToken: null } : null);
      setSelected(null);
      setSection('websites');
    } catch (error) {
      notifyError(error);
    }
  }

  async function changeAdminPassword(currentPassword: string, newPassword: string) {
    setBusy(true);
    try {
      const result = await apiPost<{ csrfToken: string }>('/api/auth/password', { currentPassword, newPassword });
      setCsrfToken(result.csrfToken);
      setSession((current) => current ? { ...current, csrfToken: result.csrfToken } : current);
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    } finally { setBusy(false); }
  }

  function openWebsiteDatabase(websiteId: string) {
    const site = websites.find((item) => item.id === websiteId);
    if (!site) return;
    setWebsiteTab('database');
    setSelected(site);
    setSection('websites');
  }

  async function createWebsite(data: { name: string; type: WebsiteType; domains: string; }) {
    setBusy(true);
    try {
      await apiPost('/api/websites', { name: data.name, type: data.type, domains: data.domains.split(',').map((domain) => domain.trim()).filter(Boolean) });
      setCreateOpen(false);
      await refreshWebsites();
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }

  async function updateWebsite(id: string, patch: WebsitePatch) {
    setBusy(true);
    try {
      await apiPatch(`/api/websites/${id}`, patch);
      await refreshWebsites();
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }

  async function runtimeAction(id: string, action: 'start' | 'stop' | 'restart') {
    setBusy(true);
    try {
      await apiPost(`/api/websites/${id}/runtime/${action}`);
      await refreshWebsites();
    } catch (error) { notifyError(error); }
    finally { setBusy(false); }
  }

  async function deleteWebsite(site: Website) {
    setBusy(true);
    try {
      await api(`/api/websites/${site.id}`, { method: 'DELETE' });
      setSelected(null);
      await refreshWebsites();
    } catch (error) {
      notifyError(error);
    } finally {
      setBusy(false);
    }
  }

  const visibleSites = useMemo(() => websites.filter((site) => {
    const needle = filter.trim().toLowerCase();
    return !needle || site.name.toLowerCase().includes(needle) || site.domains.some((domain) => domain.includes(needle));
  }), [websites, filter]);

  if (loading) return <main className="min-vh-100 d-flex align-items-center justify-content-center"><div className="spinner-border text-primary" role="status"><span className="visually-hidden">Loading</span></div></main>;
  if (!session?.authenticated) return <AuthScreen setup={!session?.setupComplete} busy={busy} onSubmit={authenticate} />;

  return (
    <div className="min-vh-100">
      {notice && <div className={`alert alert-${notice.tone} alert-dismissible position-fixed top-0 end-0 m-3 shadow`} style={{ zIndex: 1090 }} role="status">{notice.message}<button type="button" className="btn-close" aria-label="Dismiss" onClick={() => setNotice(null)} /></div>}
      <header className="navbar bg-body border-bottom"><div className="container-xl"><a className="navbar-brand d-flex align-items-center gap-2 mb-0" href="#websites" onClick={(event) => { event.preventDefault(); setSection('websites'); setSelected(null); }}><img className="brand-logo" src="/morrow-panel.svg" alt="" /><span>Morrow Panel</span></a><button className="btn btn-outline-secondary btn-sm" type="button" aria-label="Sign out" onClick={() => void logout()}><LogOut size={16} /><span className={`ms-2 ${colorScheme === 'dark' ? 'text-white' : ''}`}>Sign out</span></button></div></header>
      <main className="container-xl py-4">
        <nav className="d-flex flex-wrap gap-2 mb-4" aria-label="Panel sections">
          <button className="btn btn-light text-dark" style={{ backgroundColor: "#fff", borderColor: "#dee2e6", color: "#212529" }} type="button" aria-current={section === 'websites' ? 'page' : undefined} onClick={() => { setSection('websites'); setSelected(null); }}>Websites</button>
          {runtimes.mariadb && <button className="btn btn-light text-dark" style={{ backgroundColor: "#fff", borderColor: "#dee2e6", color: "#212529" }} type="button" aria-current={section === 'databases' ? 'page' : undefined} onClick={() => { setSection('databases'); setSelected(null); }}>Databases</button>}
          <button className="btn btn-light text-dark" style={{ backgroundColor: "#fff", borderColor: "#dee2e6", color: "#212529" }} type="button" aria-current={section === 'settings' ? 'page' : undefined} onClick={() => { setSection('settings'); setSelected(null); }}>Settings</button>
        </nav>
        {section === 'websites' && (selected ? <WebsiteDetail site={selected} initialTab={websiteTab} colorScheme={colorScheme} busy={busy} directHttps={runtimes.directHttps} mariadb={runtimes.mariadb} onBack={() => { setSelected(null); setWebsiteTab('overview'); }} onUpdate={updateWebsite} onDelete={async (site) => setDeleteCandidate(site)} onRuntime={runtimeAction} /> : <>
          <div className="d-flex flex-column flex-sm-row align-items-sm-end justify-content-between gap-3 mb-4"><div><h1 className="h3 mb-1">Websites</h1><p className="text-body-secondary mb-0">Manage sites, domains, and application runtimes.</p></div><button className="btn btn-primary" type="button" onClick={() => setCreateOpen(true)}><Plus size={16} className="me-1" />Create website</button></div>
          <div className="d-flex flex-column flex-sm-row gap-2 mb-3"><div className="input-group"><span className="input-group-text"><Search size={15} /></span><input className="form-control" aria-label="Search websites" placeholder="Search websites" value={filter} onChange={(event) => setFilter(event.currentTarget.value)} /></div><button className="btn btn-outline-secondary" type="button" aria-label="Refresh websites" onClick={() => void refreshWebsites()}><RefreshCw size={16} /><span className="ms-2 d-sm-none">Refresh</span></button></div>
          <WebsitesTable sites={visibleSites} allCount={websites.length} onSelect={(site) => { setWebsiteTab('overview'); setSelected(site); }} />
        </>)}
        {section === 'databases' && runtimes.mariadb && <DatabasesPage onOpenWebsite={openWebsiteDatabase} />}
        {section === 'settings' && <PanelSettings busy={busy} colorScheme={colorScheme} onColorScheme={setColorScheme} onChangePassword={changeAdminPassword} />}
      </main>
      <CreateWebsiteModal opened={createOpen} busy={busy} runtimes={runtimes} onClose={() => setCreateOpen(false)} onSubmit={createWebsite} />
      {deleteCandidate && <ConfirmModal title="Delete website?" message={`Delete ${deleteCandidate.name} and all of its files? This cannot be undone.`} busy={busy} onCancel={() => setDeleteCandidate(null)} onConfirm={() => { const site = deleteCandidate; setDeleteCandidate(null); void deleteWebsite(site); }} />}
    </div>
  );
}

function CreateWebsiteModal({ opened, busy, runtimes, onClose, onSubmit }: { opened: boolean; busy: boolean; runtimes: RuntimeCapabilities; onClose: () => void; onSubmit: (data: { name: string; type: WebsiteType; domains: string; }) => Promise<void>; }) {
  const [name, setName] = useState('');
  const [type, setType] = useState<WebsiteType>('static');
  const [domains, setDomains] = useState('');
  useEffect(() => { if (opened) { setName(''); setType('static'); setDomains(''); } }, [opened]);
  if (!opened) return null;
  const supported = (Object.entries(typeLabels) as Array<[WebsiteType, string]>).filter(([value]) => runtimes[value]);
  return <><div className="modal d-block" role="dialog" aria-modal="true" aria-labelledby="create-website-title" onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}><div className="modal-dialog modal-dialog-centered"><div className="modal-content">
    <form onSubmit={(event) => { event.preventDefault(); if (name.trim() && domains.split(',').some((domain) => domain.trim())) void onSubmit({ name: name.trim(), type, domains }); }}>
      <div className="modal-header"><h2 className="modal-title fs-5" id="create-website-title">Create website</h2><button className="btn-close" type="button" aria-label="Close" onClick={onClose} /></div>
      <div className="modal-body">
        <div className="mb-3"><label className="form-label" htmlFor="website-name">Website name</label><input className="form-control" id="website-name" placeholder="Example site" value={name} onChange={(event) => setName(event.currentTarget.value)} required /></div>
        <div className="mb-3"><label className="form-label" htmlFor="website-type">Application type</label><select className="form-select" id="website-type" value={type} onChange={(event) => setType(event.currentTarget.value as WebsiteType)}>{supported.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
        <div><label className="form-label" htmlFor="website-domains">Domains</label><input className="form-control" id="website-domains" placeholder="example.com, www.example.com" value={domains} onChange={(event) => setDomains(event.currentTarget.value)} required /><div className="form-text">Separate aliases with commas.</div></div>
      </div>
      <div className="modal-footer"><button className="btn btn-outline-secondary" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create website'}</button></div>
    </form>
  </div></div></div><div className="modal-backdrop show" onClick={onClose} /> </>;
}

function StatusBadge({ status }: { status: string }) {
  const color = status === 'running' ? 'success' : status === 'disabled' ? 'secondary' : status === 'failed' || status === 'unhealthy' ? 'danger' : 'primary';
  return <span className={`badge text-bg-${color}`}>{status}</span>;
}

type WebsitePatch = { enabled?: boolean; name?: string; domains?: string[]; documentRoot?: string; indexFiles?: string[]; errorPage404?: string; spaFallback?: boolean; startCommand?: string[]; buildCommand?: string[] | null; environment?: Record<string, string>; tlsCertificatePath?: string; tlsKeyPath?: string; forceHttps?: boolean; phpUploadLimitMb?: number; phpExecutionLimitSeconds?: number; };
function WebsiteDetail({ site, initialTab, colorScheme, busy, directHttps, mariadb, onBack, onUpdate, onDelete, onRuntime }: { site: Website; initialTab: string | null; colorScheme: 'light' | 'dark'; busy: boolean; directHttps: boolean; mariadb: boolean; onBack: () => void; onUpdate: (id: string, patch: WebsitePatch) => Promise<void>; onDelete: (site: Website) => Promise<void>; onRuntime: (id: string, action: 'start' | 'stop' | 'restart') => Promise<void>; }) {
  const [tab, setTab] = useState<string | null>(initialTab);
  useEffect(() => setTab(initialTab), [site.id, initialTab]);
  return <>
    <button className="btn btn-link link-secondary text-decoration-none px-0 mb-3" type="button" onClick={onBack}><ArrowLeft size={15} className="me-1" />Websites</button>
    <div className="d-flex flex-column flex-md-row justify-content-between align-items-md-start gap-3 mb-4"><div><h1 className="h3 mb-1">{site.name}</h1><div className="d-flex flex-wrap align-items-center gap-2"><span className="text-body-secondary">{site.domains.join(', ')}</span><StatusBadge status={site.status} /></div></div><div className="d-flex gap-2"><button className="btn btn-outline-secondary" type="button" disabled={busy} onClick={() => void onUpdate(site.id, { enabled: !site.enabled })}>{site.enabled ? 'Disable' : 'Enable'}</button><button className="btn btn-outline-danger" type="button" disabled={busy} onClick={() => void onDelete(site)}>Delete</button></div></div>
    <nav className="nav nav-tabs" aria-label="Website sections">{([['overview', 'Overview'], ['files', 'Files'], ...(mariadb ? [['database', 'Database']] : []), ['settings', 'Settings']] as Array<[string, string]>).map(([value, label]) => <button key={value} className={`nav-link ${tab === value ? 'active' : ''}`} style={tab === value ? { color: colorScheme === 'dark' ? '#f8f9fa' : '#212529', backgroundColor: colorScheme === 'dark' ? '#212529' : '#fff', borderColor: colorScheme === 'dark' ? '#495057' : '#dee2e6' } : undefined} type="button" aria-current={tab === value ? 'page' : undefined} onClick={() => setTab(value)}>{label}</button>)}</nav>
    <div className="pt-4">{tab === 'overview' && <Overview site={site} busy={busy} onRuntime={onRuntime} />}{tab === 'files' && <FilesPanel site={site} />}{mariadb && tab === 'database' && <DatabasePanel site={site} />}{tab === 'settings' && <Settings site={site} busy={busy} directHttps={directHttps} onUpdate={onUpdate} />}</div>
  </>;
}

function Overview({ site, busy, onRuntime }: { site: Website; busy: boolean; onRuntime: (id: string, action: 'start' | 'stop' | 'restart') => Promise<void>; }) {
  const [log, setLog] = useState('');
  const [phpLog, setPhpLog] = useState('');
  useEffect(() => {
    if (site.type === 'node' || site.type === 'nextjs') void api<{ log: string }>(`/api/websites/${site.id}/runtime/logs`).then((result) => setLog(result.log)).catch(notifyError);
    if (site.type === 'php') void api<{ log: string }>(`/api/websites/${site.id}/php/logs`).then((result) => setPhpLog(result.log)).catch(notifyError);
  }, [site.id, site.status, site.type]);
  async function refreshPhpLog() {
    try { setPhpLog((await api<{ log: string }>(`/api/websites/${site.id}/php/logs`)).log); }
    catch (error) { notifyError(error); }
  }
  return <div className="d-grid gap-4"><div className="row g-3">
    {[['Application type', typeLabels[site.type]], ['Document root', site.documentRoot], ['Persistent data', '.hosting-panel/data'], ['Last updated', new Date(site.updatedAt).toLocaleString()], ['Availability', site.enabled ? 'Configured' : 'Disabled']].map(([label, value]) => <div key={label} className="col-sm-6 col-xl-4"><div className="card h-100"><div className="card-body"><div className="small text-body-secondary mb-1">{label}</div><div className="fw-semibold">{value}</div>{label === 'Persistent data' && <div className="small text-body-secondary mt-1">Node.js path: <code>PANEL_WEBSITE_DATA_DIR</code></div>}</div></div></div>)}
  </div>
    {(site.type === 'node' || site.type === 'nextjs') && <><div className="d-flex flex-wrap gap-2"><button className="btn btn-primary" disabled={busy || !site.enabled || ['starting', 'restarting', 'running'].includes(site.status)} onClick={() => void onRuntime(site.id, 'start')}>Start</button><button className="btn btn-outline-secondary" disabled={busy || !['running', 'starting', 'restarting'].includes(site.status)} onClick={() => void onRuntime(site.id, 'stop')}>Stop</button><button className="btn btn-outline-secondary" disabled={busy || !site.enabled || site.status === 'restarting'} onClick={() => void onRuntime(site.id, 'restart')}>Restart</button></div><label className="form-label" htmlFor="runtime-log">Recent runtime output</label><textarea className="form-control font-monospace" id="runtime-log" readOnly rows={8} value={log} /><DeploymentsPanel site={site} /></>}
    {site.type === 'php' && <><div className="d-flex justify-content-between align-items-center"><h2 className="h6 mb-0">Recent PHP error output</h2><button className="btn btn-outline-secondary btn-sm" onClick={() => void refreshPhpLog()}>Refresh logs</button></div><textarea className="form-control font-monospace" aria-label="Recent PHP error output" readOnly rows={8} value={phpLog} /><DeploymentsPanel site={site} /></>}
  </div>;
}

type Deployment = { id: string; state: string; releasePath: string | null; startedAt: string; finishedAt: string | null; exitCode: number | null; message: string | null };
function DeploymentsPanel({ site }: { site: Website }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [log, setLog] = useState('');
  const [busy, setBusy] = useState(false);
  const [rollbackCandidate, setRollbackCandidate] = useState<Deployment | null>(null);
  const active = deployments.find((deployment) => ['queued', 'preparing', 'installing', 'building', 'activating', 'rolling-back'].includes(deployment.state));
  async function load() {
    const result = await api<Deployment[]>(`/api/websites/${site.id}/deployments`);
    setDeployments(result);
    const current = result.find((deployment) => ['queued', 'preparing', 'installing', 'building', 'activating', 'rolling-back'].includes(deployment.state)) ?? result[0];
    if (current) {
      const detail = await api<Deployment & { log: string }>(`/api/websites/${site.id}/deployments/${current.id}`);
      setLog(detail.log);
    } else setLog('');
  }
  useEffect(() => { void load().catch(notifyError); }, [site.id]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => { void load().catch(notifyError); }, 2000);
    return () => window.clearInterval(timer);
  }, [site.id, active?.id, active?.state]);
  async function deploy() {
    setBusy(true);
    try { await apiPost(`/api/websites/${site.id}/deployments`); await load(); }
    catch (error) { notifyError(error); }
    finally { setBusy(false); }
  }
  async function cancel() {
    if (!active) return;
    try { await apiPost(`/api/websites/${site.id}/deployments/${active.id}/cancel`); await load(); }
    catch (error) { notifyError(error); }
  }
  async function rollback(deployment: Deployment) {
    try { await apiPost(`/api/websites/${site.id}/deployments/${deployment.id}/rollback`); await load(); }
    catch (error) { notifyError(error); }
  }
  const phpDeployment = site.type === 'php';
  return <section className="border-top pt-4 d-grid gap-3"><div className="d-flex flex-column flex-xl-row justify-content-between gap-3"><div><h2 className="h6 mb-1">{phpDeployment ? 'Composer dependencies' : 'Deployments'}</h2><p className="small text-body-secondary mb-0">{phpDeployment ? 'Composer installs run as the website account and activate after success.' : 'Deployments build in an isolated release and activate after success.'}</p></div><div className="d-flex gap-2"><button className="btn btn-outline-secondary" type="button" disabled={!active} onClick={() => void cancel()}>Cancel job</button><button className="btn btn-primary" type="button" disabled={busy || Boolean(active) || !site.enabled} onClick={() => void deploy()}>{busy ? 'Working…' : phpDeployment ? 'Install dependencies' : 'Deploy uploaded files'}</button></div></div>
    <div><label className="form-label" htmlFor="deployment-log">Latest deployment log</label><textarea id="deployment-log" className="form-control font-monospace" readOnly rows={8} value={log} /></div>
    {deployments.length > 0 && <div className="table-responsive"><table className="table table-sm align-middle"><thead><tr><th>Started</th><th>State</th><th>Result</th><th /></tr></thead><tbody>{deployments.map((deployment) => <tr key={deployment.id}><td>{new Date(deployment.startedAt).toLocaleString()}</td><td><StatusBadge status={deployment.state} /></td><td>{deployment.message ?? '—'}</td><td className="text-end">{(deployment.state === 'succeeded' || deployment.state === 'rolled_back') && <button className="btn btn-sm btn-outline-secondary" type="button" onClick={() => setRollbackCandidate(deployment)}>Roll back</button>}</td></tr>)}</tbody></table></div>}
    {rollbackCandidate && <ConfirmModal title="Restore release?" message={`Restore the release from ${new Date(rollbackCandidate.startedAt).toLocaleString()}?`} busy={false} onCancel={() => setRollbackCandidate(null)} onConfirm={() => { const deployment = rollbackCandidate; setRollbackCandidate(null); void rollback(deployment); }} />}
  </section>;
}

type FileItem = { name: string; type: 'file' | 'directory' | 'link'; size: number; modifiedAt: string };
function FilesPanel({ site }: { site: Website }) {
  const [items, setItems] = useState<FileItem[]>([]);
  const [currentPath, setCurrentPath] = useState('');
  const [totalFiles, setTotalFiles] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [editor, setEditor] = useState<{ path: string; content: string } | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ name: string; value: number } | null>(null);
  const [inputDialog, setInputDialog] = useState<{ title: string; label: string; value: string; submit: (value: string) => void } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{ title: string; message: string; submit: () => void } | null>(null);
  const uploading = useRef(false);
  async function load(pathname: string, nextOffset = 0) {
    setLoadingFiles(true);
    try {
      const query = new URLSearchParams({ path: pathname, offset: String(nextOffset), limit: '200' });
      const result = await api<{ items: FileItem[]; total: number }>(`/api/websites/${site.id}/files?${query}`);
      setItems(result.items);
      setTotalFiles(result.total);
      setOffset(nextOffset);
      setCurrentPath(pathname);
    } catch (error) { notifyError(error); } finally { setLoadingFiles(false); }
  }
  useEffect(() => { void load(''); }, [site.id]);
  async function openEditor(name: string) {
    const relative = [currentPath, name].filter(Boolean).join('/');
    try { setEditor(await api(`/api/websites/${site.id}/files/text?path=${encodeURIComponent(relative)}`)); }
    catch (error) { notifyError(error); }
  }
  async function saveEditor() {
    if (!editor) return;
    setEditorBusy(true);
    try { await apiPost(`/api/websites/${site.id}/files/text`, { ...editor }); setEditor(null); await load(currentPath); }
    catch (error) { notifyError(error); }
    finally { setEditorBusy(false); }
  }
  async function uploadFiles(files: FileList | File[]) {
    const queue = [...files];
    if (!queue.length || uploading.current) return;
    uploading.current = true;
    try {
      const limits = await api<{ uploadChunkBytes: number; maxUploadBytes: number }>('/api/config');
      for (const file of queue) {
        if (file.size > limits.maxUploadBytes) throw new Error(`${file.name} exceeds the configured upload size limit`);
        const selectedPath = file.webkitRelativePath || file.name;
        const relativePath = [currentPath, selectedPath].filter(Boolean).join('/');
        const storageKey = `hosting-panel-upload:${site.id}:${relativePath}:${file.size}:${file.lastModified}`;
        const uploadId = localStorage.getItem(storageKey) ?? crypto.randomUUID();
        localStorage.setItem(storageKey, uploadId);
        setUploadProgress({ name: file.name, value: 0 });
        await uploadInChunks(site.id, relativePath, file, limits.uploadChunkBytes, uploadId, (value) => setUploadProgress({ name: file.name, value }));
        localStorage.removeItem(storageKey);
      }
      await load(currentPath);
    } catch (error) { await load(currentPath); notifyError(error); }
    finally { uploading.current = false; setUploadProgress(null); }
  }
  function rename(item: FileItem) {
    const oldPath = [currentPath, item.name].filter(Boolean).join('/');
    setInputDialog({ title: 'Rename file', label: 'New path (relative to the website root)', value: oldPath, submit: (next) => { if (next && next !== oldPath) void apiPost(`/api/websites/${site.id}/files/rename`, { path: oldPath, newPath: next }).then(() => load(currentPath)).catch(notifyError); } });
  }
  function extract(item: FileItem) {
    const relative = [currentPath, item.name].filter(Boolean).join('/');
    setConfirmDialog({ title: 'Extract archive?', message: `Extract ${item.name} into a new directory beside the archive?`, submit: () => void apiPost(`/api/websites/${site.id}/files/extract`, { path: relative }).then(() => load(currentPath)).catch(notifyError) });
  }
  return <div className="d-grid gap-3" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void uploadFiles(event.dataTransfer.files); }}>
    <div className="d-flex flex-column flex-lg-row justify-content-between gap-3"><div className="d-flex align-items-center gap-2"><button className="btn btn-outline-secondary btn-sm" type="button" disabled={!currentPath} onClick={() => void load(currentPath.split('/').slice(0, -1).join('/'))}>Up</button><span className="font-monospace text-body-secondary">/{currentPath}</span></div><div className="d-flex flex-wrap gap-2">
      <button className="btn btn-outline-secondary btn-sm" onClick={() => setInputDialog({ title: 'New directory', label: 'Directory name', value: '', submit: (next) => { if (next) void apiPost(`/api/websites/${site.id}/files/directory`, { path: [currentPath, next].filter(Boolean).join('/') }).then(() => load(currentPath)).catch(notifyError); } })}>New directory</button>
      <label className={`btn btn-primary btn-sm mb-0 ${uploadProgress ? 'disabled' : ''}`}>Upload files<input className="visually-hidden" type="file" multiple disabled={uploadProgress !== null} onChange={(event) => { const input = event.currentTarget; if (input.files?.length) void uploadFiles(input.files).finally(() => { input.value = ''; }); }} /></label>
      <label className={`btn btn-outline-primary btn-sm mb-0 ${uploadProgress ? 'disabled' : ''}`}>Upload folder<input className="visually-hidden" type="file" multiple webkitdirectory="" disabled={uploadProgress !== null} onChange={(event) => { const input = event.currentTarget; if (input.files?.length) void uploadFiles(input.files).finally(() => { input.value = ''; }); }} /></label>
      <button className="btn btn-outline-secondary btn-sm" onClick={() => setInputDialog({ title: 'New text file', label: 'File name', value: '', submit: (name) => { if (!name) return; const relative = [currentPath, name].filter(Boolean).join('/'); void apiPost(`/api/websites/${site.id}/files/text`, { path: relative, content: '', createOnly: true }).then(() => openEditor(name)).catch(notifyError); } })}>New text file</button>
    </div></div>
    <p className="small text-body-secondary mb-0">Drop files here to upload them. Folder uploads preserve their directory structure.</p>
    {uploadProgress && <div><div className="small mb-1">Uploading {uploadProgress.name} · {uploadProgress.value}%</div><div className="progress" role="progressbar" aria-label={`Uploading ${uploadProgress.name}`} aria-valuenow={uploadProgress.value} aria-valuemin={0} aria-valuemax={100}><div className="progress-bar" style={{ width: `${uploadProgress.value}%` }} /></div></div>}
    <div className="table-responsive border rounded"><table className="table table-hover align-middle mb-0"><thead><tr><th>Name</th><th>Size</th><th>Modified</th><th className="text-end">Actions</th></tr></thead><tbody>
      {loadingFiles ? <tr><td colSpan={4} className="text-center py-4"><span className="spinner-border spinner-border-sm" role="status"><span className="visually-hidden">Loading files</span></span></td></tr> : items.map((item) => <tr key={item.name}><td>{item.type === 'directory' ? <button className="btn btn-link p-0 text-decoration-none" onClick={() => void load([currentPath, item.name].filter(Boolean).join('/'))}>{item.name}/</button> : item.name}</td><td>{item.type === 'directory' ? '—' : formatBytes(item.size)}</td><td>{new Date(item.modifiedAt).toLocaleString()}</td><td><div className="d-flex flex-wrap justify-content-end gap-1">{item.type === 'file' && <><a className="btn btn-sm btn-outline-secondary" href={`/api/websites/${site.id}/files/download?path=${encodeURIComponent([currentPath, item.name].filter(Boolean).join('/'))}`}>Download</a><button className="btn btn-sm btn-outline-secondary" onClick={() => void openEditor(item.name)}>Edit</button>{/\.zip$/i.test(item.name) && <button className="btn btn-sm btn-outline-secondary" onClick={() => extract(item)}>Extract</button>}</>}<button className="btn btn-sm btn-outline-secondary" onClick={() => rename(item)}>Rename</button><button className="btn btn-sm btn-outline-danger" onClick={() => setConfirmDialog({ title: 'Delete file?', message: `Delete ${item.name}?`, submit: () => void api(`/api/websites/${site.id}/files?path=${encodeURIComponent([currentPath, item.name].filter(Boolean).join('/'))}`, { method: 'DELETE' }).then(() => load(currentPath)).catch(notifyError) })}>Delete</button></div></td></tr>)}
      {!loadingFiles && items.length === 0 && <tr><td colSpan={4} className="text-center text-body-secondary py-4">This directory is empty.</td></tr>}
    </tbody></table></div>
    {totalFiles > 200 && <div className="d-flex justify-content-between align-items-center"><span className="small text-body-secondary">Showing {offset + 1}–{Math.min(offset + items.length, totalFiles)} of {totalFiles} entries</span><div className="btn-group btn-group-sm"><button className="btn btn-outline-secondary" disabled={offset === 0 || loadingFiles} onClick={() => void load(currentPath, Math.max(0, offset - 200))}>Previous</button><button className="btn btn-outline-secondary" disabled={offset + 200 >= totalFiles || loadingFiles} onClick={() => void load(currentPath, offset + 200)}>Next</button></div></div>}
    {inputDialog && <InputModal title={inputDialog.title} label={inputDialog.label} value={inputDialog.value} onCancel={() => setInputDialog(null)} onSubmit={(value) => { inputDialog.submit(value); setInputDialog(null); }} />}
    {confirmDialog && <ConfirmModal title={confirmDialog.title} message={confirmDialog.message} busy={false} onCancel={() => setConfirmDialog(null)} onConfirm={() => { confirmDialog.submit(); setConfirmDialog(null); }} />}
    {editor && <><div className="modal d-block" role="dialog" aria-modal="true" aria-labelledby="editor-title"><div className="modal-dialog modal-xl modal-dialog-centered"><div className="modal-content"><div className="modal-header"><h2 className="modal-title fs-5" id="editor-title">{editor.path}</h2><button className="btn-close" aria-label="Close" onClick={() => setEditor(null)} /></div><div className="modal-body"><label className="form-label" htmlFor="file-contents">File contents</label><textarea className="form-control font-monospace" id="file-contents" rows={20} value={editor.content} onChange={(event) => { const content = event.currentTarget.value; setEditor((current) => current ? { ...current, content } : current); }} /></div><div className="modal-footer"><button className="btn btn-outline-secondary" onClick={() => setEditor(null)}>Cancel</button><button className="btn btn-primary" disabled={editorBusy} onClick={() => void saveEditor()}>{editorBusy ? 'Saving…' : 'Save file'}</button></div></div></div></div><div className="modal-backdrop show" /></>}
  </div>;
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

function DatabasesPage({ onOpenWebsite }: { onOpenWebsite: (websiteId: string) => void }) {
  const [databases, setDatabases] = useState<ManagedDatabase[]>([]);
  const [loading, setLoading] = useState(true);
  async function refresh() {
    try { setDatabases(await api<ManagedDatabase[]>('/api/databases')); }
    catch (error) { notifyError(error); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);
  return <><div className="d-flex justify-content-between align-items-end mb-4"><div><h1 className="h3 mb-1">Databases</h1><p className="text-body-secondary mb-0">MariaDB databases managed by this panel.</p></div><button className="btn btn-outline-secondary" aria-label="Refresh databases" onClick={() => void refresh()}><RefreshCw size={16} /></button></div><div className="table-responsive border rounded"><table className="table table-hover align-middle mb-0"><thead><tr><th>Website</th><th>Domain</th><th>Database</th><th>Username</th><th>Created</th><th /></tr></thead><tbody>{loading ? <tr><td colSpan={6} className="text-center py-4"><span className="spinner-border spinner-border-sm" role="status" /></td></tr> : databases.map((database) => <tr key={database.websiteId ?? database.name}><td className="fw-semibold">{database.websiteName}</td><td>{database.domain}</td><td><code>{database.name}</code></td><td><code>{database.username}</code></td><td>{database.createdAt ? new Date(database.createdAt).toLocaleDateString() : '—'}</td><td><button className="btn btn-sm btn-outline-secondary" onClick={() => database.websiteId && onOpenWebsite(database.websiteId)}>Open website</button></td></tr>)}{!loading && databases.length === 0 && <tr><td colSpan={6} className="text-center text-body-secondary py-4">No databases yet. Create one from a website’s Database tab.</td></tr>}</tbody></table></div></>;
}

function PanelSettings({ busy, colorScheme, onColorScheme, onChangePassword }: { busy: boolean; colorScheme: 'light' | 'dark'; onColorScheme: (value: 'light' | 'dark') => void; onChangePassword: (currentPassword: string, newPassword: string) => Promise<boolean> }) {
  return <section className="card" style={{ maxWidth: 560 }}><div className="card-body"><h1 className="h3 mb-4">Settings</h1><label className="form-label" htmlFor="color-scheme">Color scheme</label><select id="color-scheme" className="form-select mb-4" value={colorScheme} onChange={(event) => onColorScheme(event.currentTarget.value as 'light' | 'dark')}><option value="light">Light</option><option value="dark">Dark</option></select><h2 className="h5">Administrator password</h2><form onSubmit={(event) => { event.preventDefault(); const formElement = event.currentTarget; const data = new FormData(formElement); const current = String(data.get('currentPassword')); const next = String(data.get('newPassword')); const confirm = String(data.get('confirmPassword')); if (next.length < 12 || next !== confirm) { notifyError(new Error(next.length < 12 ? 'Use at least 12 characters.' : 'Passwords do not match.')); return; } void onChangePassword(current, next).then((ok) => { if (ok) formElement.reset(); }); }}><div className="mb-3"><label className="form-label" htmlFor="current-password">Current password</label><input id="current-password" name="currentPassword" type="password" autoComplete="current-password" className="form-control" required /></div><div className="mb-3"><label className="form-label" htmlFor="new-password">New password</label><input id="new-password" name="newPassword" type="password" autoComplete="new-password" minLength={12} className="form-control" required /><div className="form-text">Use at least 12 characters.</div></div><div className="mb-3"><label className="form-label" htmlFor="confirm-password">Confirm new password</label><input id="confirm-password" name="confirmPassword" type="password" autoComplete="new-password" className="form-control" required /></div><p className="small text-body-secondary">Changing the password signs out other panel sessions.</p><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Change password'}</button></form></div></section>;
}

function DatabasePanel({ site }: { site: Website }) {
  const [database, setDatabase] = useState<ManagedDatabase | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  async function refresh() { setDatabase((await api<{ database: ManagedDatabase | null }>(`/api/websites/${site.id}/database`)).database); }
  useEffect(() => { void refresh().catch(notifyError).finally(() => setLoading(false)); }, [site.id]);
  async function create() { setBusy(true); try { const result = await apiPost<{ database: ManagedDatabase & { password: string } }>(`/api/websites/${site.id}/database`); setDatabase(result.database); setPassword(result.database.password); } catch (error) { notifyError(error); } finally { setBusy(false); } }
  async function remove() { setBusy(true); try { await api(`/api/websites/${site.id}/database`, { method: 'DELETE' }); setDatabase(null); setPassword(null); setConfirmDelete(false); } catch (error) { notifyError(error); } finally { setBusy(false); } }
  if (loading) return <div className="text-center py-5"><span className="spinner-border spinner-border-sm" role="status"><span className="visually-hidden">Loading database</span></span></div>;
  return <section className="card" style={{ maxWidth: 640 }}><div className="card-body"><h2 className="h4">MariaDB</h2><p className="text-body-secondary">Manage one database and restricted user for this website.</p>{database ? <><dl className="row"><dt className="col-sm-3">Database</dt><dd className="col-sm-9"><code>{database.name}</code></dd><dt className="col-sm-3">Username</dt><dd className="col-sm-9"><code>{database.username}</code></dd><dt className="col-sm-3">Host</dt><dd className="col-sm-9"><code>{database.host}</code></dd></dl>{password && <><div className="alert alert-warning">Copy the generated password now. It is only shown once.</div><label className="form-label" htmlFor="database-password">Generated password</label><div className="input-group mb-3"><input id="database-password" className="form-control font-monospace" readOnly value={password} /><button className="btn btn-outline-secondary" onClick={() => void navigator.clipboard.writeText(password)}>Copy</button></div></>}<button className="btn btn-outline-danger" onClick={() => setConfirmDelete(true)} disabled={busy}>Delete database</button></> : <><p>No managed database exists for this website. Creation generates a unique database, a localhost-only user, and a random password.</p><button className="btn btn-primary" onClick={() => void create()} disabled={busy}>{busy ? 'Creating…' : 'Create database'}</button></>}</div>{confirmDelete && <ConfirmModal title="Delete database?" message="Database contents and its user will be permanently removed." busy={busy} onCancel={() => setConfirmDelete(false)} onConfirm={() => void remove()} />}</section>;
}

function Settings({ site, busy, directHttps, onUpdate }: { site: Website; busy: boolean; directHttps: boolean; onUpdate: (id: string, patch: WebsitePatch) => Promise<void>; }) {
  const [spaFallback, setSpaFallback] = useState(site.spaFallback);
  const [forceHttps, setForceHttps] = useState(site.forceHttps);
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget); const value = (key: string) => String(form.get(key) ?? '');
    try {
      const documentRoot = value('documentRoot');
      if (documentRoot.startsWith('/') || documentRoot.split('/').includes('..')) throw new Error('Use a relative document root inside the website.');
      const patch: WebsitePatch = { name: value('name').trim(), domains: value('domains').split(',').map((v) => v.trim()).filter(Boolean), documentRoot, indexFiles: value('indexFiles').split(',').map((v) => v.trim()).filter(Boolean), errorPage404: value('errorPage404').trim(), spaFallback };
      if (directHttps) { const cert = value('tlsCertificatePath').trim(), key = value('tlsKeyPath').trim(); if (Boolean(cert) !== Boolean(key) || (forceHttps && !cert)) throw new Error('Set both TLS paths before enabling HTTPS redirects.'); Object.assign(patch, { tlsCertificatePath: cert, tlsKeyPath: key, forceHttps }); }
      if (site.type === 'node' || site.type === 'nextjs') { const start = JSON.parse(value('startCommand')), build = JSON.parse(value('buildCommand')), env = JSON.parse(value('environment')); if (!Array.isArray(start) || !start.length || !start.every((x) => typeof x === 'string') || (build !== null && (!Array.isArray(build) || !build.every((x) => typeof x === 'string'))) || !env || Array.isArray(env) || typeof env !== 'object' || !Object.values(env).every((x) => typeof x === 'string')) throw new Error('Commands must be string arrays and environment must be a string object.'); Object.assign(patch, { startCommand: start, buildCommand: build, environment: env }); }
      if (site.type === 'php') Object.assign(patch, { phpUploadLimitMb: Number(value('phpUploadLimitMb')), phpExecutionLimitSeconds: Number(value('phpExecutionLimitSeconds')) });
      void onUpdate(site.id, patch);
    } catch (error) { notifyError(error); }
  }
  return <div className="card" style={{ maxWidth: 760 }}><div className="card-body"><h2 className="h4 mb-3">Website settings</h2><form className="d-grid gap-3" onSubmit={submit}>
    <Field label="Website name" name="name" defaultValue={site.name} required /><Field label="Domains" name="domains" defaultValue={site.domains.join(', ')} help="Separate hostnames with commas." required /><Field label="Document root" name="documentRoot" defaultValue={site.documentRoot} help="Relative to the website files directory." /><Field label="Index files" name="indexFiles" defaultValue={site.indexFiles.join(', ')} required /><Field label="Custom 404 page" name="errorPage404" defaultValue={site.errorPage404 ?? ''} />
    {directHttps ? <><Field label="TLS certificate file" name="tlsCertificatePath" defaultValue={site.tlsCertificatePath ?? ''} /><Field label="TLS private key file" name="tlsKeyPath" defaultValue={site.tlsKeyPath ?? ''} /><div className="form-check"><input className="form-check-input" id="force-https" type="checkbox" checked={forceHttps} onChange={(e) => setForceHttps(e.currentTarget.checked)} /><label className="form-check-label" htmlFor="force-https">Redirect HTTP to HTTPS</label></div></> : <div className="alert alert-secondary mb-0">TLS is handled by the external proxy or Cloudflare Tunnel.</div>}
    {(site.type === 'node' || site.type === 'nextjs') && <><TextAreaField label="Start command (JSON array)" name="startCommand" value={JSON.stringify(site.startCommand ? JSON.parse(site.startCommand) : site.type === 'nextjs' ? ['npm', 'run', 'start'] : ['node', 'server.js'], null, 2)} /><TextAreaField label="Build command (JSON array or null)" name="buildCommand" value={JSON.stringify(site.buildCommand ? JSON.parse(site.buildCommand) : ['npm', 'run', 'build'], null, 2)} /><TextAreaField label="Environment (JSON object)" name="environment" value={JSON.stringify(site.environment ?? {}, null, 2)} /></>}
    {site.type === 'php' && <div className="row"><div className="col"><Field label="PHP upload limit (MiB)" name="phpUploadLimitMb" type="number" defaultValue={String(site.phpUploadLimitMb)} min="1" max="1024" /></div><div className="col"><Field label="PHP execution limit (seconds)" name="phpExecutionLimitSeconds" type="number" defaultValue={String(site.phpExecutionLimitSeconds)} min="10" max="600" /></div></div>}
    {site.type === 'static' && <div className="form-check"><input className="form-check-input" id="spa-fallback" type="checkbox" checked={spaFallback} onChange={(e) => setSpaFallback(e.currentTarget.checked)} /><label className="form-check-label" htmlFor="spa-fallback">Single page application fallback</label></div>}
    <button className="btn btn-primary justify-self-start" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save settings'}</button></form><hr /><div className="d-flex justify-content-between align-items-center"><div><strong>Website enabled</strong><div className="small text-body-secondary">Disabled sites are removed from generated routing.</div></div><button className="btn btn-outline-secondary" disabled={busy} onClick={() => void onUpdate(site.id, { enabled: !site.enabled })}>{site.enabled ? 'Disable' : 'Enable'}</button></div></div></div>;
}
function Field({ label, name, defaultValue, help, required, type = 'text', min, max }: { label: string; name: string; defaultValue: string; help?: string; required?: boolean; type?: string; min?: string; max?: string }) { const id = `field-${name}`; return <div><label className="form-label" htmlFor={id}>{label}</label><input className="form-control" id={id} name={name} type={type} defaultValue={defaultValue} required={required} min={min} max={max} />{help && <div className="form-text">{help}</div>}</div>; }
function TextAreaField({ label, name, value }: { label: string; name: string; value: string }) { const id = `field-${name}`; return <div><label className="form-label" htmlFor={id}>{label}</label><textarea className="form-control font-monospace" rows={4} id={id} name={name} defaultValue={value} /></div>; }
function ConfirmModal({ title, message, busy, onCancel, onConfirm }: { title: string; message: string; busy: boolean; onCancel: () => void; onConfirm: () => void }) { return <><div className="modal d-block" role="dialog" aria-modal="true" aria-labelledby="confirm-title"><div className="modal-dialog modal-dialog-centered"><div className="modal-content"><div className="modal-header"><h2 id="confirm-title" className="modal-title fs-5">{title}</h2><button className="btn-close" onClick={onCancel} aria-label="Close" /></div><div className="modal-body">{message}</div><div className="modal-footer"><button className="btn btn-outline-secondary" onClick={onCancel}>Cancel</button><button className="btn btn-danger" disabled={busy} onClick={onConfirm}>{busy ? 'Working…' : 'Delete'}</button></div></div></div></div><div className="modal-backdrop show" /></>; }


function InputModal({ title, label, value, onCancel, onSubmit }: { title: string; label: string; value: string; onCancel: () => void; onSubmit: (value: string) => void }) { const [input, setInput] = useState(value); return <><div className="modal d-block" role="dialog" aria-modal="true" aria-labelledby="input-title"><div className="modal-dialog modal-dialog-centered"><form className="modal-content" onSubmit={(event) => { event.preventDefault(); onSubmit(input.trim()); }}><div className="modal-header"><h2 id="input-title" className="modal-title fs-5">{title}</h2><button type="button" className="btn-close" aria-label="Close" onClick={onCancel} /></div><div className="modal-body"><label className="form-label" htmlFor="dialog-input">{label}</label><input autoFocus className="form-control" id="dialog-input" value={input} onChange={(event) => setInput(event.currentTarget.value)} required /></div><div className="modal-footer"><button type="button" className="btn btn-outline-secondary" onClick={onCancel}>Cancel</button><button className="btn btn-primary" type="submit">Continue</button></div></form></div></div><div className="modal-backdrop show" /></>; }
