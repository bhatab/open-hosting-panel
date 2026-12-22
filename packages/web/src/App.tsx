import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionIcon,
  Alert,
  AppShell,
  Badge,
  Button,
  Center,
  Code,
  Container,
  CopyButton,
  Divider,
  Group,
  Loader,
  Modal,
  NumberInput,
  PasswordInput,
  Progress,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Tabs,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
  useComputedColorScheme,
  useMantineColorScheme,
} from '@mantine/core';
import { useForm } from '@mantine/form';
import { notifications } from '@mantine/notifications';
import { ArrowLeft, LogOut, Plus, RefreshCw, Search } from 'lucide-react';
import { api, apiPatch, apiPost, setCsrfToken, uploadInChunks, type Website, type WebsiteType } from './api';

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
  notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Request failed', message: error instanceof Error ? error.message : 'Please try again.', color: 'red' });
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [websites, setWebsites] = useState<Website[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeCapabilities>({ static: true, php: false, node: false, nextjs: false, directHttps: false, mariadb: false });
  const [selected, setSelected] = useState<Website | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [section, setSection] = useState<AppSection>('websites');
  const [websiteTab, setWebsiteTab] = useState<string | null>('overview');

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

  async function authenticate(password: string, setup: boolean) {
    setBusy(true);
    try {
      const result = await apiPost<{ csrfToken: string }>(setup ? '/api/auth/setup' : '/api/auth/login', { password });
      setCsrfToken(result.csrfToken);
      setSession({ setupComplete: true, authenticated: true, csrfToken: result.csrfToken });
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: setup ? 'Administrator created' : 'Signed in', message: 'Websites are ready.', color: 'green' });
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
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Password changed', message: 'Other panel sessions were signed out.', color: 'green' });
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
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Website created', message: `${data.name} is configured.`, color: 'green' });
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
    if (!window.confirm(`Delete ${site.name} and all of its files? This cannot be undone.`)) return;
    setBusy(true);
    try {
      await api(`/api/websites/${site.id}`, { method: 'DELETE' });
      setSelected(null);
      await refreshWebsites();
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Website deleted', message: site.name, color: 'green' });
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

  if (loading) return <Center h="100vh"><Loader aria-label="Loading panel" /></Center>;
  if (!session?.authenticated) return <AuthScreen setup={!session?.setupComplete} busy={busy} onSubmit={authenticate} />;

  return (
    <AppShell header={{ height: 58 }} padding="lg" className="panel-shell">
      <AppShell.Header className="topbar">
        <Container size="xl" h="100%" className="topbar-inner">
          <Group justify="space-between" h="100%">
            <Group gap="sm">
              <img className="brand-logo" src="/open-hosting-panel.svg" alt="" />
              <Text fw={700} size="sm">Open Hosting Panel</Text>
            </Group>
            <Tooltip label="Sign out">
              <ActionIcon variant="subtle" color="gray" aria-label="Sign out" onClick={() => void logout()}><LogOut size={17} /></ActionIcon>
            </Tooltip>
          </Group>
        </Container>
      </AppShell.Header>
      <AppShell.Main>
        <Container size="xl" className="main-content">
          <Tabs value={section} onChange={(value) => {
            if (value === 'websites' || value === 'databases' || value === 'settings') {
              setSection(value);
              if (value !== 'websites') setSelected(null);
            }
          }}>
            <Tabs.List aria-label="Panel sections">
              <Tabs.Tab value="websites">Websites</Tabs.Tab>
              {runtimes.mariadb && <Tabs.Tab value="databases">Databases</Tabs.Tab>}
              <Tabs.Tab value="settings">Settings</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="websites" pt="lg">
              {selected ? (
                <WebsiteDetail site={selected} initialTab={websiteTab} busy={busy} directHttps={runtimes.directHttps} mariadb={runtimes.mariadb} onBack={() => { setSelected(null); setWebsiteTab('overview'); }} onUpdate={updateWebsite} onDelete={deleteWebsite} onRuntime={runtimeAction} />
              ) : <>
              <Group justify="space-between" align="flex-end" mb="lg" className="page-heading">
                <div>
                  <Title order={1} size="h2">Websites</Title>
                  <Text c="dimmed" size="sm" mt={4}>Manage sites, domains, and application runtimes.</Text>
                </div>
                <Button leftSection={<Plus size={16} />} onClick={() => setCreateOpen(true)}>Create website</Button>
              </Group>
              <Group mb="md" justify="space-between" className="table-controls">
                <TextInput aria-label="Search websites" placeholder="Search websites" leftSection={<Search size={15} />} value={filter} onChange={(event) => setFilter(event.currentTarget.value)} />
                <Tooltip label="Refresh websites"><ActionIcon variant="default" aria-label="Refresh websites" onClick={() => void refreshWebsites()}><RefreshCw size={16} /></ActionIcon></Tooltip>
              </Group>
              <div className="table-wrap">
                <Table verticalSpacing="sm" highlightOnHover className="website-table">
                  <Table.Thead><Table.Tr><Table.Th>Website</Table.Th><Table.Th>Domain</Table.Th><Table.Th>Type</Table.Th><Table.Th>Status</Table.Th><Table.Th>Updated</Table.Th><Table.Th aria-label="Actions" /></Table.Tr></Table.Thead>
                  <Table.Tbody>
                    {visibleSites.map((site) => (
                        <Table.Tr key={site.id} className="clickable-row" onClick={() => { setWebsiteTab('overview'); setSelected(site); }} tabIndex={0} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setWebsiteTab('overview'); setSelected(site); } }}>
                        <Table.Td><Text fw={600} size="sm">{site.name}</Text></Table.Td>
                        <Table.Td><Text size="sm" c="dimmed">{site.domains[0]}</Text></Table.Td>
                        <Table.Td><Text size="sm">{typeLabels[site.type]}</Text></Table.Td>
                        <Table.Td><StatusBadge status={site.status} /></Table.Td>
                        <Table.Td><Text size="sm" c="dimmed">{new Date(site.updatedAt).toLocaleDateString()}</Text></Table.Td>
                        <Table.Td />
                      </Table.Tr>
                    ))}
                    {visibleSites.length === 0 && <Table.Tr><Table.Td colSpan={6}><div className="empty-state"><Text fw={600}>{websites.length ? 'No matching websites' : 'No websites yet'}</Text><Text size="sm" c="dimmed">{websites.length ? 'Change the search to see other websites.' : 'Create a website to configure its domain and runtime.'}</Text></div></Table.Td></Table.Tr>}
                  </Table.Tbody>
                </Table>
              </div>
              </>}
            </Tabs.Panel>
            {runtimes.mariadb && <Tabs.Panel value="databases" pt="lg"><DatabasesPage onOpenWebsite={openWebsiteDatabase} /></Tabs.Panel>}
            <Tabs.Panel value="settings" pt="lg"><PanelSettings busy={busy} onChangePassword={changeAdminPassword} /></Tabs.Panel>
          </Tabs>
        </Container>
      </AppShell.Main>
      <CreateWebsiteModal opened={createOpen} busy={busy} runtimes={runtimes} onClose={() => setCreateOpen(false)} onSubmit={createWebsite} />
    </AppShell>
  );
}

function AuthScreen({ setup, busy, onSubmit }: { setup: boolean; busy: boolean; onSubmit: (password: string, setup: boolean) => Promise<void>; }) {
  const form = useForm({ initialValues: { password: '', confirm: '' }, validate: {
    password: (value) => value.length < 12 ? 'Use at least 12 characters' : null,
    confirm: (value, values) => setup && value !== values.password ? 'Passwords do not match' : null,
  } });
  return (
    <main className="auth-page">
      <Container size={400}>
        <div className="auth-brand"><img className="brand-logo brand-logo-large" src="/open-hosting-panel.svg" alt="" /><Text fw={700}>Open Hosting Panel</Text></div>
        <div className="auth-panel">
          <Title order={1} size="h2">{setup ? 'Create administrator' : 'Sign in'}</Title>
          <Text c="dimmed" size="sm" mt={6} mb="lg">{setup ? 'Set the password for this panel.' : 'Enter your administrator password.'}</Text>
          <form onSubmit={form.onSubmit((values) => void onSubmit(values.password, setup))}>
            <Stack gap="md">
              <PasswordInput label="Password" autoComplete={setup ? 'new-password' : 'current-password'} autoFocus required {...form.getInputProps('password')} />
              {setup && <PasswordInput label="Confirm password" autoComplete="new-password" required {...form.getInputProps('confirm')} />}
              <Button type="submit" loading={busy} fullWidth>{setup ? 'Create administrator' : 'Sign in'}</Button>
            </Stack>
          </form>
        </div>
      </Container>
    </main>
  );
}

function CreateWebsiteModal({ opened, busy, runtimes, onClose, onSubmit }: { opened: boolean; busy: boolean; runtimes: RuntimeCapabilities; onClose: () => void; onSubmit: (data: { name: string; type: WebsiteType; domains: string; }) => Promise<void>; }) {
  const form = useForm({ initialValues: { name: '', type: 'static' as WebsiteType, domains: '' }, validate: {
    name: (value) => value.trim() ? null : 'Enter a website name',
    domains: (value) => value.split(',').some((domain) => domain.trim()) ? null : 'Enter at least one domain',
  } });
  return <Modal opened={opened} onClose={onClose} title="Create website" centered>
    <form onSubmit={form.onSubmit((values) => void onSubmit(values))}>
      <Stack gap="md">
        <TextInput label="Website name" placeholder="Example site" required {...form.getInputProps('name')} />
        <Select label="Application type" data={(Object.entries(typeLabels) as Array<[WebsiteType, string]>).filter(([type]) => runtimes[type]).map(([value, label]) => ({ value, label }))} allowDeselect={false} required {...form.getInputProps('type')} />
        {(!runtimes.php || !runtimes.node || !runtimes.nextjs) && <Alert color="gray" title="Some runtimes unavailable">{[
          !runtimes.php ? 'PHP' : '', !runtimes.node ? 'Node.js' : '', !runtimes.nextjs ? 'Next.js' : '',
        ].filter(Boolean).join(', ')} runtime support is not installed in this environment.</Alert>}
        <TextInput label="Domains" placeholder="example.com, www.example.com" description="Separate aliases with commas." required {...form.getInputProps('domains')} />
        <Group justify="flex-end" mt="sm"><Button variant="default" onClick={onClose}>Cancel</Button><Button type="submit" loading={busy}>Create website</Button></Group>
      </Stack>
    </form>
  </Modal>;
}

function StatusBadge({ status }: { status: string }) {
  const color = status === 'running' ? 'green' : status === 'disabled' ? 'gray' : status === 'failed' || status === 'unhealthy' ? 'red' : 'blue';
  return <Badge color={color} variant="light" size="sm">{status}</Badge>;
}

type WebsitePatch = { enabled?: boolean; name?: string; domains?: string[]; documentRoot?: string; indexFiles?: string[]; errorPage404?: string; spaFallback?: boolean; startCommand?: string[]; buildCommand?: string[] | null; environment?: Record<string, string>; tlsCertificatePath?: string; tlsKeyPath?: string; forceHttps?: boolean; phpUploadLimitMb?: number; phpExecutionLimitSeconds?: number; };
function WebsiteDetail({ site, initialTab, busy, directHttps, mariadb, onBack, onUpdate, onDelete, onRuntime }: { site: Website; initialTab: string | null; busy: boolean; directHttps: boolean; mariadb: boolean; onBack: () => void; onUpdate: (id: string, patch: WebsitePatch) => Promise<void>; onDelete: (site: Website) => Promise<void>; onRuntime: (id: string, action: 'start' | 'stop' | 'restart') => Promise<void>; }) {
  const [tab, setTab] = useState<string | null>(initialTab);
  useEffect(() => setTab(initialTab), [site.id, initialTab]);
  return <>
    <Button variant="subtle" color="gray" leftSection={<ArrowLeft size={15} />} onClick={onBack} mb="md">Websites</Button>
    <Group justify="space-between" align="flex-start" mb="lg" className="page-heading">
      <div><Title order={1} size="h2">{site.name}</Title><Group gap="xs" mt={6}><Text size="sm" c="dimmed">{site.domains.join(', ')}</Text><StatusBadge status={site.status} /></Group></div>
      <Group><Button variant="default" loading={busy} onClick={() => void onUpdate(site.id, { enabled: !site.enabled })}>{site.enabled ? 'Disable' : 'Enable'}</Button><Button color="red" variant="light" loading={busy} onClick={() => void onDelete(site)}>Delete</Button></Group>
    </Group>
    <Tabs value={tab} onChange={setTab}>
      <Tabs.List><Tabs.Tab value="overview">Overview</Tabs.Tab><Tabs.Tab value="files">Files</Tabs.Tab>{mariadb && <Tabs.Tab value="database">Database</Tabs.Tab>}<Tabs.Tab value="settings">Settings</Tabs.Tab></Tabs.List>
      <Tabs.Panel value="overview" pt="lg"><Overview site={site} busy={busy} onRuntime={onRuntime} /></Tabs.Panel>
      <Tabs.Panel value="files" pt="lg"><FilesPanel site={site} /></Tabs.Panel>
      {mariadb && <Tabs.Panel value="database" pt="lg"><DatabasePanel site={site} /></Tabs.Panel>}
      <Tabs.Panel value="settings" pt="lg"><Settings site={site} busy={busy} directHttps={directHttps} onUpdate={onUpdate} /></Tabs.Panel>
    </Tabs>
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
  return <Stack gap="md"><div className="details-grid">
    <div className="detail-item"><Text size="xs" c="dimmed">Application type</Text><Text size="sm" fw={600}>{typeLabels[site.type]}</Text></div>
    <div className="detail-item"><Text size="xs" c="dimmed">Document root</Text><Text size="sm" fw={600}>{site.documentRoot}</Text></div>
    <div className="detail-item"><Text size="xs" c="dimmed">Last updated</Text><Text size="sm" fw={600}>{new Date(site.updatedAt).toLocaleString()}</Text></div>
    <div className="detail-item"><Text size="xs" c="dimmed">Availability</Text><Text size="sm" fw={600}>{site.enabled ? 'Configured' : 'Disabled'}</Text><Text size="xs" c="dimmed">Public reachability is not checked yet.</Text></div>
  </div>
    {(site.type === 'node' || site.type === 'nextjs') && <><Group><Button loading={busy} disabled={!site.enabled || ['starting', 'restarting', 'running'].includes(site.status)} onClick={() => void onRuntime(site.id, 'start')}>Start</Button><Button variant="default" loading={busy} disabled={!['running', 'starting', 'restarting'].includes(site.status)} onClick={() => void onRuntime(site.id, 'stop')}>Stop</Button><Button variant="default" loading={busy} disabled={!site.enabled || site.status === 'restarting'} onClick={() => void onRuntime(site.id, 'restart')}>Restart</Button></Group><Textarea label="Recent runtime output" readOnly autosize minRows={5} maxRows={14} value={log} styles={{ input: { fontFamily: 'monospace' } }} /><DeploymentsPanel site={site} /></>}
    {site.type === 'php' && <><Group justify="space-between"><Text fw={600} size="sm">Recent PHP error output</Text><Button variant="default" onClick={() => void refreshPhpLog()}>Refresh logs</Button></Group><Textarea aria-label="Recent PHP error output" readOnly autosize minRows={5} maxRows={14} value={phpLog} styles={{ input: { fontFamily: 'monospace' } }} /><DeploymentsPanel site={site} /></>}
  </Stack>;
}

type Deployment = { id: string; state: string; releasePath: string | null; startedAt: string; finishedAt: string | null; exitCode: number | null; message: string | null };
function DeploymentsPanel({ site }: { site: Website }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [log, setLog] = useState('');
  const [busy, setBusy] = useState(false);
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
    if (!window.confirm(`Restore the release from ${new Date(deployment.startedAt).toLocaleString()}?`)) return;
    try { await apiPost(`/api/websites/${site.id}/deployments/${deployment.id}/rollback`); await load(); }
    catch (error) { notifyError(error); }
  }
  const phpDeployment = site.type === 'php';
  return <Stack gap="sm"><Divider /><Group justify="space-between"><div><Text fw={600} size="sm">{phpDeployment ? 'Composer dependencies' : 'Deployments'}</Text><Text c="dimmed" size="xs">{phpDeployment ? 'Composer runs in staging as the website account; the vendor directory and lockfile activate only after install succeeds.' : 'Builds run in isolated releases and activate only after a successful build and startup.'}</Text></div><Group><Button variant="default" disabled={!active} onClick={() => void cancel()}>Cancel job</Button><Button loading={busy} disabled={Boolean(active) || !site.enabled} onClick={() => void deploy()}>{phpDeployment ? 'Install dependencies' : 'Deploy uploaded files'}</Button></Group></Group>
    <Textarea label="Latest deployment log" readOnly autosize minRows={5} maxRows={14} value={log} styles={{ input: { fontFamily: 'monospace' } }} />
    {deployments.length > 0 && <Table><Table.Thead><Table.Tr><Table.Th>Started</Table.Th><Table.Th>State</Table.Th><Table.Th>Result</Table.Th><Table.Th /></Table.Tr></Table.Thead><Table.Tbody>{deployments.map((deployment) => <Table.Tr key={deployment.id}><Table.Td>{new Date(deployment.startedAt).toLocaleString()}</Table.Td><Table.Td><StatusBadge status={deployment.state} /></Table.Td><Table.Td>{deployment.message ?? '—'}</Table.Td><Table.Td>{(deployment.state === 'succeeded' || deployment.state === 'rolled_back') && <Button size="compact-sm" variant="subtle" onClick={() => void rollback(deployment)}>Roll back</Button>}</Table.Td></Table.Tr>)}</Table.Tbody></Table>}
  </Stack>;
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
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Upload complete', message: `${queue.length} file${queue.length === 1 ? '' : 's'} uploaded.`, color: 'green' });
    } catch (error) { await load(currentPath); notifyError(error); }
    finally { uploading.current = false; setUploadProgress(null); }
  }
  function rename(item: FileItem) {
    const oldPath = [currentPath, item.name].filter(Boolean).join('/');
    const next = window.prompt('New path (relative to the website root)', oldPath);
    if (next && next !== oldPath) void apiPost(`/api/websites/${site.id}/files/rename`, { path: oldPath, newPath: next }).then(() => load(currentPath)).catch(notifyError);
  }
  function extract(item: FileItem) {
    const relative = [currentPath, item.name].filter(Boolean).join('/');
    if (window.confirm(`Extract ${item.name} into a new directory beside the archive?`)) void apiPost(`/api/websites/${site.id}/files/extract`, { path: relative }).then(() => load(currentPath)).catch(notifyError);
  }
  return <Stack gap="md" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void uploadFiles(event.dataTransfer.files); }}>
    <Group justify="space-between"><Group><Button variant="subtle" disabled={!currentPath} onClick={() => void load(currentPath.split('/').slice(0, -1).join('/'))}>Up</Button><Text size="sm" c="dimmed">/{currentPath}</Text></Group><Group><Button variant="default" onClick={() => { const next = window.prompt('Directory name'); if (next) void apiPost(`/api/websites/${site.id}/files/directory`, { path: [currentPath, next].filter(Boolean).join('/') }).then(() => load(currentPath)).catch(notifyError); }}>New directory</Button><Button component="label" variant="default" disabled={uploadProgress !== null}>Upload folder<input hidden type="file" multiple webkitdirectory="" onChange={(event) => { const input = event.currentTarget; if (input.files?.length) void uploadFiles(input.files).finally(() => { input.value = ''; }); }} /></Button><Button component="label" disabled={uploadProgress !== null}>Upload files<input hidden type="file" multiple onChange={(event) => { const input = event.currentTarget; if (input.files?.length) void uploadFiles(input.files).finally(() => { input.value = ''; }); }} /></Button><Button variant="default" onClick={() => { const name = window.prompt('Text file name'); if (!name) return; const relative = [currentPath, name].filter(Boolean).join('/'); void apiPost(`/api/websites/${site.id}/files/text`, { path: relative, content: '', createOnly: true }).then(() => openEditor(name)).catch(notifyError); }}>New text file</Button></Group></Group>
    <Text size="xs" c="dimmed">Drop files here to upload them to this directory, or use Upload folder to preserve a folder’s structure.</Text>
    {uploadProgress && <Stack gap={4}><Text size="xs">Uploading {uploadProgress.name} · {uploadProgress.value}%</Text><Progress value={uploadProgress.value} aria-label={`Uploading ${uploadProgress.name}`} /></Stack>}
    <div className="table-wrap"><Table><Table.Thead><Table.Tr><Table.Th>Name</Table.Th><Table.Th>Size</Table.Th><Table.Th>Modified</Table.Th><Table.Th /></Table.Tr></Table.Thead><Table.Tbody>
      {loadingFiles ? <Table.Tr><Table.Td colSpan={4}><Center p="lg"><Loader size="sm" /></Center></Table.Td></Table.Tr> : items.map((item) => <Table.Tr key={item.name}><Table.Td>{item.type === 'directory' ? <Button variant="subtle" size="compact-sm" onClick={() => void load([currentPath, item.name].filter(Boolean).join('/'))}>{item.name}/</Button> : item.name}</Table.Td><Table.Td>{item.type === 'directory' ? '—' : formatBytes(item.size)}</Table.Td><Table.Td>{new Date(item.modifiedAt).toLocaleString()}</Table.Td><Table.Td><Group gap={4} justify="flex-end">{item.type === 'file' && <><Button component="a" href={`/api/websites/${site.id}/files/download?path=${encodeURIComponent([currentPath, item.name].filter(Boolean).join('/'))}`} size="compact-sm" variant="subtle">Download</Button><Button size="compact-sm" variant="subtle" onClick={() => void openEditor(item.name)}>Edit</Button>{/\.zip$/i.test(item.name) && <Button size="compact-sm" variant="subtle" onClick={() => extract(item)}>Extract</Button>}</>}<Button size="compact-sm" variant="subtle" onClick={() => rename(item)}>Rename</Button><Button variant="subtle" size="compact-sm" color="red" onClick={() => { if (window.confirm(`Delete ${item.name}?`)) void api(`/api/websites/${site.id}/files?path=${encodeURIComponent([currentPath, item.name].filter(Boolean).join('/'))}`, { method: 'DELETE' }).then(() => load(currentPath)).catch(notifyError); }}>Delete</Button></Group></Table.Td></Table.Tr>)}
      {!loadingFiles && items.length === 0 && <Table.Tr><Table.Td colSpan={4}><Text ta="center" c="dimmed" size="sm" p="lg">This directory is empty.</Text></Table.Td></Table.Tr>}
    </Table.Tbody></Table></div>
    {totalFiles > 200 && <Group justify="space-between"><Text size="xs" c="dimmed">Showing {offset + 1}–{Math.min(offset + items.length, totalFiles)} of {totalFiles} entries</Text><Group gap="xs"><Button size="compact-sm" variant="default" disabled={offset === 0 || loadingFiles} onClick={() => void load(currentPath, Math.max(0, offset - 200))}>Previous</Button><Button size="compact-sm" variant="default" disabled={offset + 200 >= totalFiles || loadingFiles} onClick={() => void load(currentPath, offset + 200)}>Next</Button></Group></Group>}
    <Modal opened={editor !== null} onClose={() => setEditor(null)} title={editor?.path} size="xl" centered>
      <Stack>
        <Textarea
          label="File contents"
          autosize
          minRows={16}
          maxRows={28}
          styles={{ input: { fontFamily: 'monospace' } }}
          value={editor?.content ?? ''}
          onChange={(event) => {
            const content = event.currentTarget.value;
            setEditor((current) => current ? { ...current, content } : current);
          }}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={() => setEditor(null)}>Cancel</Button>
          <Button loading={editorBusy} onClick={() => void saveEditor()}>Save file</Button>
        </Group>
      </Stack>
    </Modal>
  </Stack>;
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
  return <>
    <Group justify="space-between" align="flex-end" mb="lg" className="page-heading">
      <div><Title order={1} size="h2">Databases</Title><Text c="dimmed" size="sm" mt={4}>MariaDB databases managed by this panel.</Text></div>
      <Tooltip label="Refresh databases"><ActionIcon variant="default" aria-label="Refresh databases" onClick={() => void refresh()}><RefreshCw size={16} /></ActionIcon></Tooltip>
    </Group>
    <div className="table-wrap"><Table verticalSpacing="sm"><Table.Thead><Table.Tr><Table.Th>Website</Table.Th><Table.Th>Domain</Table.Th><Table.Th>Database</Table.Th><Table.Th>Username</Table.Th><Table.Th>Created</Table.Th><Table.Th /></Table.Tr></Table.Thead>
      <Table.Tbody>
        {loading ? <Table.Tr><Table.Td colSpan={6}><Center p="lg"><Loader size="sm" /></Center></Table.Td></Table.Tr> : databases.map((database) => <Table.Tr key={database.websiteId ?? database.name}>
          <Table.Td><Text fw={600} size="sm">{database.websiteName}</Text></Table.Td><Table.Td>{database.domain}</Table.Td><Table.Td><Code>{database.name}</Code></Table.Td><Table.Td><Code>{database.username}</Code></Table.Td><Table.Td>{database.createdAt ? new Date(database.createdAt).toLocaleDateString() : '—'}</Table.Td>
          <Table.Td><Button size="compact-sm" variant="subtle" onClick={() => database.websiteId && onOpenWebsite(database.websiteId)}>Open website</Button></Table.Td>
        </Table.Tr>)}
        {!loading && databases.length === 0 && <Table.Tr><Table.Td colSpan={6}><div className="empty-state"><Text fw={600}>No databases yet</Text><Text size="sm" c="dimmed">Create a MariaDB database from a website’s Database tab.</Text></div></Table.Td></Table.Tr>}
      </Table.Tbody>
    </Table></div>
  </>;
}

function PanelSettings({ busy, onChangePassword }: { busy: boolean; onChangePassword: (currentPassword: string, newPassword: string) => Promise<boolean> }) {
  const { setColorScheme } = useMantineColorScheme();
  const computedColorScheme = useComputedColorScheme('light');
  const form = useForm({ initialValues: { currentPassword: '', newPassword: '', confirmPassword: '' }, validate: {
    currentPassword: (value) => value ? null : 'Enter your current password',
    newPassword: (value) => value.length < 12 ? 'Use at least 12 characters' : null,
    confirmPassword: (value, values) => value === values.newPassword ? null : 'Passwords do not match',
  } });
  return <Stack maw={520} gap="md">
    <div><Title order={2} size="h3">Settings</Title></div>
    <Stack gap="xs">
      <Text fw={600} size="sm">Color scheme</Text>
      <SegmentedControl aria-label="Color scheme" value={computedColorScheme} onChange={(value) => setColorScheme(value as 'light' | 'dark')} data={[{ label: 'Light', value: 'light' }, { label: 'Dark', value: 'dark' }]} />
    </Stack>
    <form onSubmit={form.onSubmit(async (values) => { if (await onChangePassword(values.currentPassword, values.newPassword)) form.reset(); })}>
      <Stack gap="md"><PasswordInput label="Current password" autoComplete="current-password" required {...form.getInputProps('currentPassword')} /><PasswordInput label="New password" autoComplete="new-password" description="Use at least 12 characters." required {...form.getInputProps('newPassword')} /><PasswordInput label="Confirm new password" autoComplete="new-password" required {...form.getInputProps('confirmPassword')} /><Text size="xs" c="dimmed">Changing the password signs out all other panel sessions.</Text><Group justify="flex-end"><Button type="submit" loading={busy}>Change password</Button></Group></Stack>
    </form>
  </Stack>;
}

function DatabasePanel({ site }: { site: Website }) {
  const [database, setDatabase] = useState<ManagedDatabase | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  async function refresh() {
    const result = await api<{ database: ManagedDatabase | null }>(`/api/websites/${site.id}/database`);
    setDatabase(result.database);
  }
  useEffect(() => { void refresh().catch(notifyError).finally(() => setLoading(false)); }, [site.id]);
  async function create() {
    setBusy(true);
    try {
      const result = await apiPost<{ database: ManagedDatabase & { password: string } }>(`/api/websites/${site.id}/database`);
      setDatabase(result.database);
      setPassword(result.database.password);
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Database created', message: 'Copy the generated password now. It is only shown once.', color: 'green' });
    } catch (error) { notifyError(error); } finally { setBusy(false); }
  }
  async function remove() {
    if (!window.confirm('Delete this database and its user? Database contents will be permanently removed.')) return;
    setBusy(true);
    try {
      await api(`/api/websites/${site.id}/database`, { method: 'DELETE' });
      setDatabase(null);
      setPassword(null);
      notifications.show({ closeButtonProps: { 'aria-label': 'Dismiss notification' }, title: 'Database deleted', message: 'The database and its user were removed.', color: 'green' });
    } catch (error) { notifyError(error); } finally { setBusy(false); }
  }
  if (loading) return <Center py="xl"><Loader size="sm" /></Center>;
  return <Stack maw={640} gap="md">
    <div><Title order={3} size="h4">MariaDB</Title><Text c="dimmed" size="sm" mt={4}>Manage one database and restricted user for this website.</Text></div>
    {database ? <>
      <div className="details-grid">
        <div className="detail-item"><Text size="xs" c="dimmed">Database</Text><Code>{database.name}</Code></div>
        <div className="detail-item"><Text size="xs" c="dimmed">Username</Text><Code>{database.username}</Code></div>
        <div className="detail-item"><Text size="xs" c="dimmed">Host</Text><Code>{database.host}</Code></div>
      </div>
      {password && <Alert color="yellow" title="Copy the password now">The panel does not store this password and cannot show it again. If you lose it, delete and recreate the database.</Alert>}
      {password && <Group><TextInput label="Generated password" value={password} readOnly style={{ flex: 1 }} /><CopyButton value={password}>{({ copied, copy }) => <Button mt="auto" variant="default" onClick={copy}>{copied ? 'Copied' : 'Copy password'}</Button>}</CopyButton></Group>}
      <Button color="red" variant="light" loading={busy} onClick={() => void remove()}>Delete database</Button>
    </> : <>
      <Text size="sm" c="dimmed">No managed database exists for this website. Creation generates a unique database, a localhost-only user, and a random password.</Text>
      <Button loading={busy} onClick={() => void create()}>Create database</Button>
    </>}
  </Stack>;
}

function Settings({ site, busy, directHttps, onUpdate }: { site: Website; busy: boolean; directHttps: boolean; onUpdate: (id: string, patch: WebsitePatch) => Promise<void>; }) {
  const form = useForm({ initialValues: { name: site.name, domains: site.domains.join(', '), documentRoot: site.documentRoot,
    indexFiles: site.indexFiles.join(', '), errorPage404: site.errorPage404 ?? '', spaFallback: site.spaFallback,
    tlsCertificatePath: site.tlsCertificatePath ?? '', tlsKeyPath: site.tlsKeyPath ?? '', forceHttps: site.forceHttps,
    startCommand: JSON.stringify(site.startCommand ? JSON.parse(site.startCommand) : site.type === 'nextjs' ? ['npm', 'run', 'start'] : ['node', 'server.js'], null, 2),
    buildCommand: JSON.stringify(site.buildCommand ? JSON.parse(site.buildCommand) : ['npm', 'run', 'build'], null, 2),
    environment: JSON.stringify(site.environment ?? {}, null, 2),
    phpUploadLimitMb: site.phpUploadLimitMb,
    phpExecutionLimitSeconds: site.phpExecutionLimitSeconds }, validate: {
    name: (value) => value.trim() ? null : 'Enter a website name',
    domains: (value) => value.split(',').some((domain) => domain.trim()) ? null : 'Enter at least one domain',
    documentRoot: (value) => value.startsWith('/') || value.split('/').includes('..') ? 'Use a relative path inside the website' : null,
    indexFiles: (value) => value.split(',').some((file) => file.trim()) ? null : 'Enter at least one index filename',
    errorPage404: (value) => value && (value.includes('/') || value === '.' || value === '..') ? 'Use a filename inside the document root' : null,
  } });
  return <Stack maw={560} gap="md">
    <form onSubmit={form.onSubmit((values) => {
      try {
        const runtimePatch: Partial<WebsitePatch> = {};
        if (site.type === 'node' || site.type === 'nextjs') {
          const startCommand = JSON.parse(values.startCommand) as unknown;
          const buildCommand = JSON.parse(values.buildCommand) as unknown;
          const environment = JSON.parse(values.environment) as unknown;
          if (!Array.isArray(startCommand) || startCommand.length === 0 || !startCommand.every((part) => typeof part === 'string')) throw new Error('Start command must be a JSON array of strings.');
          if (buildCommand !== null && (!Array.isArray(buildCommand) || !buildCommand.every((part) => typeof part === 'string'))) throw new Error('Build command must be null or a JSON array of strings.');
          if (!environment || typeof environment !== 'object' || Array.isArray(environment) || !Object.values(environment).every((value) => typeof value === 'string')) throw new Error('Environment must be a JSON object with string values.');
          runtimePatch.startCommand = startCommand as string[];
          runtimePatch.buildCommand = buildCommand as string[] | null;
          runtimePatch.environment = environment as Record<string, string>;
        }
        if (site.type === 'php') {
          if (typeof values.phpUploadLimitMb !== 'number' || values.phpUploadLimitMb < 1 || values.phpUploadLimitMb > 1024) throw new Error('PHP upload limit must be from 1 to 1024 MiB.');
          if (typeof values.phpExecutionLimitSeconds !== 'number' || values.phpExecutionLimitSeconds < 10 || values.phpExecutionLimitSeconds > 600) throw new Error('PHP execution limit must be from 10 to 600 seconds.');
          runtimePatch.phpUploadLimitMb = values.phpUploadLimitMb;
          runtimePatch.phpExecutionLimitSeconds = values.phpExecutionLimitSeconds;
        }
        if (directHttps && Boolean(values.tlsCertificatePath.trim()) !== Boolean(values.tlsKeyPath.trim())) throw new Error('Set both TLS file paths, or clear both.');
        if (directHttps && values.forceHttps && (!values.tlsCertificatePath.trim() || !values.tlsKeyPath.trim())) throw new Error('Add a certificate and private key before forcing HTTPS.');
        void onUpdate(site.id, { name: values.name.trim(), domains: values.domains.split(',').map((domain) => domain.trim()).filter(Boolean), documentRoot: values.documentRoot,
          indexFiles: values.indexFiles.split(',').map((file) => file.trim()).filter(Boolean), errorPage404: values.errorPage404.trim(), spaFallback: values.spaFallback,
          ...(directHttps ? { tlsCertificatePath: values.tlsCertificatePath.trim(), tlsKeyPath: values.tlsKeyPath.trim(), forceHttps: values.forceHttps } : {}),
          ...runtimePatch });
      } catch (error) { notifyError(error); }
    })}>
      <Stack gap="md">
        <TextInput label="Website name" required {...form.getInputProps('name')} />
        <TextInput label="Domains" description="Separate hostnames with commas." required {...form.getInputProps('domains')} />
        <TextInput label="Document root" description="Relative to the website files directory. Leave empty to use the site root." {...form.getInputProps('documentRoot')} />
        <TextInput label="Index files" description="Ordered filenames, separated by commas." required {...form.getInputProps('indexFiles')} />
        <TextInput label="Custom 404 page" description="Optional filename inside the document root, such as 404.html." {...form.getInputProps('errorPage404')} />
        {directHttps ? <><TextInput label="TLS certificate file" description="Optional PEM certificate chain path readable by Nginx. Leave both TLS paths empty when TLS terminates at an external proxy." placeholder="/etc/letsencrypt/live/example.com/fullchain.pem" {...form.getInputProps('tlsCertificatePath')} /><TextInput label="TLS private key file" description="Private key path readable by Nginx. The panel stores only this path." placeholder="/etc/letsencrypt/live/example.com/privkey.pem" {...form.getInputProps('tlsKeyPath')} /><Group justify="space-between"><div><Text fw={600} size="sm">Redirect HTTP to HTTPS</Text><Text c="dimmed" size="xs">Forwarded protocol headers are honored only from addresses in PANEL_TRUST_PROXY.</Text></div><Button type="button" disabled={!form.values.tlsCertificatePath.trim() || !form.values.tlsKeyPath.trim()} variant={form.values.forceHttps ? 'filled' : 'default'} onClick={() => form.setFieldValue('forceHttps', !form.values.forceHttps)}>{form.values.forceHttps ? 'Enabled' : 'Disabled'}</Button></Group></> : <Alert color="gray" title="TLS handled by your proxy">This environment does not open a direct HTTPS listener. Configure certificates and HTTPS termination on your external reverse proxy or Cloudflare Tunnel.</Alert>}
        {(site.type === 'node' || site.type === 'nextjs') && <><Textarea label="Start command (JSON array)" description={'Example: ["node", "server.js"]'} minRows={2} {...form.getInputProps('startCommand')} /><Textarea label="Build command (JSON array or null)" description="Saved for the build workflow. Use null to skip builds." minRows={2} {...form.getInputProps('buildCommand')} /><Textarea label="Environment (JSON object)" description={'Example: {"NODE_ENV": "production"}'} minRows={3} {...form.getInputProps('environment')} /></>}
        {site.type === 'php' && <Group grow><NumberInput label="PHP upload limit (MiB)" min={1} max={1024} step={1} {...form.getInputProps('phpUploadLimitMb')} /><NumberInput label="PHP execution limit (seconds)" min={10} max={600} step={10} {...form.getInputProps('phpExecutionLimitSeconds')} /></Group>}
        {site.type === 'static' && <Group justify="space-between"><div><Text fw={600} size="sm">Single page application fallback</Text><Text c="dimmed" size="xs">Send unknown routes to index.html.</Text></div><Button type="button" variant={form.values.spaFallback ? 'filled' : 'default'} onClick={() => form.setFieldValue('spaFallback', !form.values.spaFallback)}>{form.values.spaFallback ? 'Enabled' : 'Disabled'}</Button></Group>}
        <Group justify="flex-end"><Button type="submit" loading={busy}>Save settings</Button></Group>
      </Stack>
    </form>
    <Divider />
    <Group justify="space-between"><div><Text fw={600} size="sm">Website enabled</Text><Text c="dimmed" size="xs">Disabled sites are removed from generated routing.</Text></div><Button loading={busy} variant="default" onClick={() => void onUpdate(site.id, { enabled: !site.enabled })}>{site.enabled ? 'Disable' : 'Enable'}</Button></Group>
  </Stack>;
}
