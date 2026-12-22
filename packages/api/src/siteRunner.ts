import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const configSchema = z.object({
  startCommand: z.array(z.string().min(1).max(4096)).min(1).max(128),
  environment: z.record(z.string(), z.string().max(8192)),
  port: z.number().int().min(1024).max(65535),
  workingDirectory: z.string().optional(),
});

const [, , siteId, mode, siteRoot, encodedCommand, requestedWorkingDirectory, encodedEnvironment] = process.argv;
if (!siteId || !['start', 'command'].includes(mode ?? '') || !siteRoot || !/^[0-9a-f-]{36}$/i.test(siteId)) {
  process.stderr.write('Runtime runner arguments are invalid\n');
  process.exit(64);
}

let runtime: z.infer<typeof configSchema> | undefined;
if (mode === 'start') {
  let encoded: string;
  try { encoded = await readFile(path.join(siteRoot, '.hosting-panel-runtime.json'), 'utf8'); }
  catch (error) {
    process.stderr.write(`Runtime configuration could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(78);
  }
  let decoded: unknown;
  try { decoded = JSON.parse(encoded); }
  catch { process.stderr.write('Runtime configuration is not valid JSON\n'); process.exit(78); }
  const parsed = configSchema.safeParse(decoded);
  if (!parsed.success) {
    process.stderr.write('Runtime configuration is invalid\n');
    process.exit(78);
  }
  runtime = parsed.data;
}
const command = mode === 'command' ? (() => {
  try { return z.array(z.string().min(1).max(4096)).min(1).max(128).parse(JSON.parse(encodedCommand ?? 'null')); }
  catch { return null; }
})() : runtime?.startCommand;
if (!command) {
  process.stderr.write('Command arguments are invalid\n');
  process.exit(64);
}
let workingDirectory = siteRoot;
if (mode === 'start' && runtime?.workingDirectory) workingDirectory = runtime.workingDirectory;
if (mode === 'command' && requestedWorkingDirectory) workingDirectory = requestedWorkingDirectory;
const resolvedRoot = path.resolve(siteRoot);
await mkdir(path.join(resolvedRoot, '.hosting-panel', 'data'), { recursive: true, mode: 0o750 });
const resolvedWorkingDirectory = path.resolve(workingDirectory);
if (resolvedWorkingDirectory !== resolvedRoot && !resolvedWorkingDirectory.startsWith(`${resolvedRoot}${path.sep}`)) {
  process.stderr.write('Working directory is outside the website directory\n');
  process.exit(64);
}
const executable = command[0];
if (!executable) process.exit(64);
let environment: Record<string, string> = {};
if (mode === 'start') {
  environment = runtime?.environment ?? {};
} else {
  try {
    const parsedEnvironment: unknown = JSON.parse(encodedEnvironment ?? '{}');
    environment = z.record(z.string(), z.string().max(8192)).parse(parsedEnvironment);
  } catch {
    process.stderr.write('Command environment is invalid\n');
    process.exit(64);
  }
}
const child = spawn(executable, command.slice(1), {
  cwd: resolvedWorkingDirectory,
  env: {
    HOME: siteRoot,
    PATH: '/usr/local/bin:/usr/bin:/bin',
    NODE_ENV: 'production',
    ...environment,
    ...(mode === 'start' ? {
      HOST: '127.0.0.1',
      HOSTNAME: '127.0.0.1',
      PORT: String(runtime!.port),
      PANEL_WEBSITE_ID: siteId,
      PANEL_WEBSITE_DATA_DIR: path.join(resolvedRoot, '.hosting-panel', 'data'),
    } : {}),
  },
  shell: false,
  detached: process.platform !== 'win32',
  stdio: 'inherit',
});

let stopped = false;
let escalation: NodeJS.Timeout | undefined;
function signalApplication(signal: NodeJS.Signals) {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* The process group may already have exited. */ }
  }
  child.kill(signal);
}
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stopped = true;
    signalApplication(signal);
    escalation = setTimeout(() => signalApplication('SIGKILL'), 4000);
  });
}
child.once('error', (error) => {
  process.stderr.write(`Application could not start: ${error.message}\n`);
  process.exitCode = 1;
});
child.once('close', (code, signal) => {
  if (escalation) clearTimeout(escalation);
  process.exitCode = stopped ? 0 : (code ?? (signal ? 1 : 0));
});
