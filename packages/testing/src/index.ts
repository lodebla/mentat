import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { fixedClock, type Clock } from '@mentat/engine';
import type { TestEgressBoundary } from './egress-origin';

export { createTestHttpsOrigin, type TestEgressBoundary, type TestHttpsOrigin } from './egress-origin';
export { administeredExerciseId, administerExercise, PROBE_RIGHT_ANSWER, probeDraft, probeVerdict, seedStudyPass, tutorTurnDone, type StudyPassSeed } from './exercises';
export { answerReturnPlanForNewAccounts } from './return-plan';
export { tutorRequestContext } from './tutor-requests';
export { vapidKeys } from './vapid';

const repositoryRoot = process.cwd();
const tsxCli = resolve(repositoryRoot, 'node_modules/tsx/dist/cli.mjs');
const webServer = resolve(repositoryRoot, 'apps/web/src/server.ts');
const workerServer = resolve(repositoryRoot, 'apps/worker/src/main.ts');
const cliEntrypoint = resolve(repositoryRoot, 'apps/cli/src/index.ts');
const migrationCommand = ['db:migrate'];

const activeEnvironments = new Set<() => Promise<void>>();
let terminating = false;
function terminateEnvironments(code: number): void {
  if (terminating) return;
  terminating = true;
  void Promise.allSettled([...activeEnvironments].map((cleanup) => cleanup())).then(() => process.exit(code));
}
const onSigterm = () => terminateEnvironments(143);
const onSigint = () => terminateEnvironments(130);

function registerEnvironment(cleanup: () => Promise<void>): void {
  if (activeEnvironments.size === 0) {
    process.on('SIGTERM', onSigterm);
    process.on('SIGINT', onSigint);
  }
  activeEnvironments.add(cleanup);
}

function unregisterEnvironment(cleanup: () => Promise<void>): void {
  activeEnvironments.delete(cleanup);
  if (activeEnvironments.size === 0) {
    process.off('SIGTERM', onSigterm);
    process.off('SIGINT', onSigint);
  }
}

/** Owns one production build for a test run; database/keyring lifetimes stay independent. */
export async function createTestWebBuild(): Promise<{ readonly distDirectory: string; close(): Promise<void> }> {
  const directory = mkdtempSync(join(repositoryRoot, 'apps/web/.next-test-build-'));
  const distDirectory = basename(directory);
  const build = startManaged('production web build', 'pnpm', ['--filter', '@mentat/web', 'build'], {
    ...process.env,
    NODE_ENV: 'production',
    NEXT_DIST_DIR: distDirectory,
  });
  let cleaning: Promise<void> | undefined;
  const close = (): Promise<void> => {
    cleaning ??= (async () => {
      try {
        await stopProcesses([build]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
        unregisterEnvironment(close);
      }
    })();
    return cleaning;
  };
  registerEnvironment(close);
  try {
    const [code, signal] = await once(build.child, 'exit');
    if (code !== 0) throw new Error(`Production web build failed (${signal ?? code}).\n${build.output}`);
    console.log(build.output);
    return { distDirectory, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface TestEnvironmentOptions {
  readonly clock?: Clock;
  readonly pluginDirectory?: string;
  readonly startWeb?: boolean;
  readonly startWorker?: boolean;
  readonly deploymentMode?: 'self-hosted' | 'managed';
  readonly allowUsernames?: boolean;
  readonly telemetryDestination?: string;
  readonly webSearchOrigin?: string;
  /** Conversation entries beyond which the Tutor context is compacted (the installation default otherwise). */
  readonly compactionThresholdEntries?: number;
  /** Days in which the «Riformula» choices are counted (the installation default otherwise). */
  readonly rephraseWindowDays?: number;
  /** Further limits of the installation to override, merged over `config/limits.json`. */
  readonly limits?: Readonly<Record<string, unknown>>;
  readonly smtp?: {
    readonly url: string;
    readonly from: string;
    readonly publicUrl?: string;
  };
  /**
   * `MENTAT_PUBLIC_URL` of web, worker and CLI (without SMTP). Otherwise it is set to the empty string, which the product reads as unset:
   * an inherited value or one in `apps/web/.env.local` (Next loads a dotenv value only for a variable absent from the environment) cannot
   * change the fixture. `smtp.publicUrl` wins for the web app.
   */
  readonly publicUrl?: string;
  /** V08: the instance's Web Push service (VAPID keys, operator contact) and the push service origins deliveries may go to. */
  readonly push?: {
    readonly publicKey: string;
    readonly privateKey: string;
    readonly subject: string;
    readonly endpointOrigins: readonly string[];
  };
  /** The test-mode boundary of `@mentat/egress` (scripted DNS, routes to a local TLS origin, its CA), for web and worker. */
  readonly egress?: TestEgressBoundary;
  /**
   * TAUGHT: whether a study exercise needs its target covered. `covered` (the default) sets the test switch `MENTAT_TEST_TARGETS_COVERED=all`:
   * every target of the approved roadmap counts as covered, so a test that is not about the gate needs no Tutor explanation first.
   * `recorded` leaves coverage to the facts (a Tutor explanation that declares the target, a valid pass, the pretest): the tests of the
   * side panel, the composer button, the Tutor's exercise action and the return turn after an outcome run with it.
   */
  readonly coverage?: 'covered' | 'recorded';
}

interface ManagedProcess {
  readonly child: ChildProcess;
  readonly name: string;
  output: string;
}

export interface TestEnvironment {
  readonly databaseName: string;
  readonly databaseUrl: string;
  readonly clock: Clock;
  readonly baseUrl: string | null;
  readonly logs: string;
  readonly masterKeyFile: string;
  /** F22: the directory web and worker share for the personal export archives (inside the environment's temporary directory). */
  readonly exportDirectory: string;
  runCli(args: readonly string[], input?: string): Promise<string>;
  /**
   * Restarts web and worker; `telemetryInformationVersion` stands in a new telemetry information text and `reviewerPromptVersion` a new
   * Reviewer prompt version from then on (CLI included); `learnRepositoryUrl` is the administrator's override of the build's
   * repository URL (`MENTAT_LEARN_REPOSITORY_URL`) from then on, `null` removes it; `artifactChecker: 'unavailable'` starts them
   * without the isolated check process of diagrams and charts. `promptRevisions` (by role, the Reviewer's being its prompt version)
   * and `ruleRevision` (the Tutor loop rules) stand in new revisions of prompts and rules, as a change to them would (T25); each
   * replaces the previous one. `memoryPolicy` stands in a build with another FSRS library, configuration or rating rule (V14), for web,
   * worker and CLI from then on, until another replaces it: web and worker of such a build wait until `mentat update` registers it.
   * `beforeStart` runs with everything stopped and the new options in force (the CLI of the new build), before web and worker start:
   * the update step of an installation. `withoutWorker` starts the web app only (`startWorker` starts a worker later). `instanceKind`
   * replaces what web, worker and CLI declare themselves (`MENTAT_INSTANCE_KIND`, `test` by default) from then on (B-TESTMODE).
   */
  restart(options?: {
    readonly telemetryInformationVersion?: string;
    readonly reviewerPromptVersion?: string;
    readonly learnRepositoryUrl?: string | null;
    readonly artifactChecker?: 'unavailable';
    readonly promptRevisions?: Readonly<Record<string, string>>;
    readonly ruleRevision?: string;
    readonly memoryPolicy?: { readonly libraryVersion?: string; readonly recallRuleVersion?: string; readonly configuration?: { readonly desiredRetention?: number } };
    readonly beforeStart?: () => Promise<void>;
    readonly withoutWorker?: boolean;
    readonly instanceKind?: 'production' | 'test';
  }): Promise<void>;
  /** Kills every worker process without a graceful stop (a crash). */
  killWorkers(): Promise<void>;
  /** Kills only the oldest worker process (a crash) and leaves the others running. */
  killOldestWorker(): Promise<void>;
  /** Kills the API process without draining persisted Tutor turns. */
  killWeb(): Promise<void>;
  /** Sends SIGTERM to worker processes and waits for their graceful shutdown. */
  stopWorkersGracefully(): Promise<void>;
  /** Sends SIGTERM to the web process and waits until it has entered draining mode. */
  beginWebShutdown(): Promise<void>;
  /** Starts one more worker process against the same database, even beside a running one. */
  startWorker(): Promise<void>;
  close(): Promise<void>;
}

export async function createTestEnvironment(options: TestEnvironmentOptions = {}): Promise<TestEnvironment> {
  const adminUrl = process.env.MENTAT_TEST_DATABASE_URL;
  if (!adminUrl) {
    throw new Error('Set MENTAT_TEST_DATABASE_URL to a PostgreSQL admin URL before running integration tests.');
  }

  const databaseName = `mentat_test_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  const databaseUrl = databaseUrlFor(adminUrl, databaseName);
  const keyringDirectory = mkdtempSync(join(tmpdir(), `mentat-keyring-${databaseName}-`));
  const masterKeyFile = join(keyringDirectory, 'master-key.json');
  const clock = options.clock ?? fixedClock(new Date('2026-01-02T03:04:05.000Z'));
  const testNow = clock.now().toISOString();
  // Bounded: a `DROP DATABASE … WITH (FORCE)` stuck behind a lock fails the cleanup instead of hanging the run.
  const adminPool = new Pool({ connectionString: adminUrl, max: 1, application_name: 'mentat-test-harness', lock_timeout: 30_000, statement_timeout: 120_000 });
  const children: ManagedProcess[] = [];
  const childEnvironment = { ...process.env };
  delete childEnvironment.MENTAT_TEST_DATABASE_URL;
  if (options.pluginDirectory) childEnvironment.MENTAT_PLUGINS_DIR = options.pluginDirectory;
  else delete childEnvironment.MENTAT_PLUGINS_DIR;
  childEnvironment.DATABASE_URL = databaseUrl;
  childEnvironment.MENTAT_MASTER_KEY_FILE = masterKeyFile;
  childEnvironment.MENTAT_EXPORT_DIR = join(keyringDirectory, 'exports');
  if (!childEnvironment.MENTAT_BUILD_INFO_FILE) {
    // The processes refuse to start without build metadata: a test build without commit stands in for local development.
    childEnvironment.MENTAT_BUILD_INFO_FILE = join(keyringDirectory, 'build-info.json');
    writeFileSync(childEnvironment.MENTAT_BUILD_INFO_FILE, JSON.stringify({ repositoryUrl: 'https://example.test/mentat', commit: '', version: '0.0.0-test' }));
  }
  childEnvironment.MENTAT_TEST_MODE = '1';
  childEnvironment.MENTAT_TEST_NOW = testNow;
  childEnvironment.MENTAT_DEPLOYMENT_MODE = options.deploymentMode ?? 'self-hosted';
  // The instances of the harness are test instances, and say so (the nightly simulated learners run only on one).
  childEnvironment.MENTAT_INSTANCE_KIND = 'test';
  childEnvironment.MENTAT_PUBLIC_URL = options.publicUrl ?? '';
  // Never send a fixture to an existing lab instance. The optional server binds a fresh loopback port per test.
  delete childEnvironment.MENTAT_LAB_ORIGIN;
  delete childEnvironment.MENTAT_LAB_PORT;
  delete childEnvironment.MENTAT_TEST_TELEMETRY_INFORMATION_VERSION;
  delete childEnvironment.MENTAT_TEST_ARTIFACT_CHECKER;
  delete childEnvironment.MENTAT_TEST_PROMPT_REVISIONS;
  delete childEnvironment.MENTAT_TEST_RULE_REVISION;
  delete childEnvironment.MENTAT_TEST_MEMORY_POLICY;
  if (options.coverage === 'recorded') delete childEnvironment.MENTAT_TEST_TARGETS_COVERED;
  else childEnvironment.MENTAT_TEST_TARGETS_COVERED = 'all';
  const limitOverrides = {
    ...(options.compactionThresholdEntries === undefined ? {} : { compactionThresholdEntries: options.compactionThresholdEntries }),
    ...(options.rephraseWindowDays === undefined ? {} : { rephraseWindowDays: options.rephraseWindowDays }),
    ...options.limits,
  };
  if (Object.keys(limitOverrides).length > 0) {
    const base = JSON.parse(readFileSync(process.env.MENTAT_LIMITS_FILE || resolve(repositoryRoot, 'config/limits.json'), 'utf8')) as Record<string, unknown>;
    const limitsFile = join(keyringDirectory, 'limits.json');
    writeFileSync(limitsFile, JSON.stringify({ ...base, ...limitOverrides }));
    childEnvironment.MENTAT_LIMITS_FILE = limitsFile;
  }
  if (options.allowUsernames) childEnvironment.MENTAT_ALLOW_USERNAMES = 'true';
  else delete childEnvironment.MENTAT_ALLOW_USERNAMES;
  if (options.telemetryDestination) childEnvironment.MENTAT_TELEMETRY_DESTINATION = options.telemetryDestination;
  else delete childEnvironment.MENTAT_TELEMETRY_DESTINATION;
  if (options.smtp) {
    childEnvironment.MENTAT_SMTP_URL = options.smtp.url;
    childEnvironment.MENTAT_SMTP_FROM = options.smtp.from;
  } else {
    delete childEnvironment.MENTAT_SMTP_URL;
    delete childEnvironment.MENTAT_SMTP_FROM;
  }
  if (options.push) {
    childEnvironment.MENTAT_PUSH_VAPID_PUBLIC_KEY = options.push.publicKey;
    childEnvironment.MENTAT_PUSH_VAPID_PRIVATE_KEY = options.push.privateKey;
    childEnvironment.MENTAT_PUSH_SUBJECT = options.push.subject;
    childEnvironment.MENTAT_PUSH_ENDPOINT_ORIGINS = options.push.endpointOrigins.join(',');
  } else {
    delete childEnvironment.MENTAT_PUSH_VAPID_PUBLIC_KEY;
    delete childEnvironment.MENTAT_PUSH_VAPID_PRIVATE_KEY;
    delete childEnvironment.MENTAT_PUSH_SUBJECT;
    delete childEnvironment.MENTAT_PUSH_ENDPOINT_ORIGINS;
  }
  if (options.webSearchOrigin && options.egress) childEnvironment.MENTAT_WEB_SEARCH_ORIGIN = options.webSearchOrigin;
  else delete childEnvironment.MENTAT_WEB_SEARCH_ORIGIN;
  if (options.egress) {
    childEnvironment.MENTAT_TEST_DNS_SERVER = options.egress.dnsServer;
    childEnvironment.MENTAT_TEST_EGRESS_ROUTES = JSON.stringify(options.egress.routes);
    childEnvironment.NODE_EXTRA_CA_CERTS = options.egress.caCertificatesFile;
  }
  const sharedBuildDirectory = process.env.MENTAT_TEST_WEB_BUILD_DIR;
  childEnvironment.NEXT_DIST_DIR = sharedBuildDirectory ?? `.next-test-${databaseName}`;

  let currentBaseUrl: string | null = null;
  const buildDirectory = resolve(repositoryRoot, 'apps/web', `.next-test-${databaseName}`);
  const { promise: initialized, resolve: finishInitialization } = Promise.withResolvers<void>();
  let cleaning: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    cleaning ??= (async () => {
      try {
        await stopProcesses(children);
        // A pool the test has just ended is still saying goodbye: dropping the database under those sessions makes the server
        // terminate them, and a closing client reports that as an uncaught error in the test's process. They leave within moments.
        for (const deadline = Date.now() + 2_000; Date.now() < deadline; await delay(10)) {
          const sessions = await adminPool.query<{ open: number }>('SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1', [databaseName]);
          if (sessions.rows[0]!.open === 0) break;
        }
        await adminPool.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      } finally {
        try {
          await adminPool.end();
        } finally {
          rmSync(keyringDirectory, { recursive: true, force: true });
          if (!sharedBuildDirectory) rmSync(buildDirectory, { recursive: true, force: true });
          unregisterEnvironment(cleanupOnSignal);
        }
      }
    })();
    return cleaning;
  };
  const cleanupOnSignal = async (): Promise<void> => {
    await initialized;
    await cleanup();
  };
  registerEnvironment(cleanupOnSignal);
  let closed = false;

  try {
    await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    await runProcess('pnpm', migrationCommand, { cwd: repositoryRoot, env: childEnvironment });

    async function startWorker(force = false): Promise<void> {
      if (!options.startWorker && !force) return;
      const workerProcess = startManaged('worker', process.execPath, ['--import', 'tsx', workerServer], childEnvironment);
      children.push(workerProcess);
      await waitForOutput(workerProcess, /WORKER_READY/);
    }

    async function startWeb(): Promise<void> {
      if (!options.startWeb) return;
      const port = await allocatePort();
      const webEnvironment: NodeJS.ProcessEnv = {
        ...childEnvironment,
        NODE_ENV: sharedBuildDirectory ? 'production' : 'development',
        HOST: '127.0.0.1',
        PORT: String(port),
        ...(options.smtp ? { MENTAT_PUBLIC_URL: options.smtp.publicUrl ?? `http://127.0.0.1:${port}` } : {}),
      };
      const webProcess = startManaged('web', process.execPath, ['--import', 'tsx', webServer], webEnvironment);
      children.push(webProcess);
      const address = await waitForOutput(webProcess, /WEB_READY http:\/\/127\.0\.0\.1:(\d+)/);
      const match = address.match(/WEB_READY http:\/\/127\.0\.0\.1:(\d+)/);
      if (!match?.[1]) {
        throw new Error(`The web process did not report its ephemeral port. Output:\\n${webProcess.output}`);
      }
      currentBaseUrl = `http://127.0.0.1:${match[1]}`;
    }

    async function startServices(withoutWorker = false): Promise<void> {
      childEnvironment.MENTAT_TEST_NOW = clock.now().toISOString();
      if (!withoutWorker) await startWorker();
      await startWeb();
    }

    await startServices();

    return {
      databaseName,
      databaseUrl,
      masterKeyFile,
      exportDirectory: childEnvironment.MENTAT_EXPORT_DIR,
      clock,
      get baseUrl() { return currentBaseUrl; },
      get logs() { return children.map((managed) => `[${managed.name}]\n${managed.output}`).join('\n'); },
      async runCli(args, input) {
        const result = await runProcess(process.execPath, [tsxCli, cliEntrypoint, ...args], {
          cwd: repositoryRoot,
          env: childEnvironment,
          input,
        });
        return result.stdout.trim();
      },
      async restart(restartOptions = {}) {
        await stopProcesses(children);
        children.length = 0;
        currentBaseUrl = null;
        if (restartOptions.telemetryInformationVersion) childEnvironment.MENTAT_TEST_TELEMETRY_INFORMATION_VERSION = restartOptions.telemetryInformationVersion;
        if (restartOptions.instanceKind) childEnvironment.MENTAT_INSTANCE_KIND = restartOptions.instanceKind;
        if (restartOptions.learnRepositoryUrl === null) delete childEnvironment.MENTAT_LEARN_REPOSITORY_URL;
        else if (restartOptions.learnRepositoryUrl !== undefined) childEnvironment.MENTAT_LEARN_REPOSITORY_URL = restartOptions.learnRepositoryUrl;
        if (restartOptions.artifactChecker === 'unavailable') childEnvironment.MENTAT_TEST_ARTIFACT_CHECKER = 'unavailable';
        if (restartOptions.reviewerPromptVersion) childEnvironment.MENTAT_TEST_REVIEWER_PROMPT_VERSION = restartOptions.reviewerPromptVersion;
        if (restartOptions.promptRevisions) {
          childEnvironment.MENTAT_TEST_PROMPT_REVISIONS = JSON.stringify(restartOptions.promptRevisions);
          // Each replaces the previous one, the Reviewer's included.
          const reviewer = restartOptions.promptRevisions.reviewer ?? restartOptions.reviewerPromptVersion;
          if (reviewer) childEnvironment.MENTAT_TEST_REVIEWER_PROMPT_VERSION = reviewer;
          else delete childEnvironment.MENTAT_TEST_REVIEWER_PROMPT_VERSION;
        }
        if (restartOptions.ruleRevision) childEnvironment.MENTAT_TEST_RULE_REVISION = restartOptions.ruleRevision;
        if (restartOptions.memoryPolicy) childEnvironment.MENTAT_TEST_MEMORY_POLICY = JSON.stringify(restartOptions.memoryPolicy);
        if (restartOptions.beforeStart) await restartOptions.beforeStart();
        await startServices(restartOptions.withoutWorker);
      },
      async killWeb() {
        for (const managed of [...children].filter(({ name }) => name === 'web')) {
          const child = managed.child;
          if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
          }
          children.splice(children.indexOf(managed), 1);
        }
        currentBaseUrl = null;
      },
      async killWorkers() {
        for (const managed of [...children].filter(({ name }) => name === 'worker')) {
          const child = managed.child;
          if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
          }
          children.splice(children.indexOf(managed), 1);
        }
      },
      async killOldestWorker() {
        const managed = children.find(({ name }) => name === 'worker');
        if (!managed) throw new Error('No worker process is running.');
        const child = managed.child;
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit');
          child.kill('SIGKILL');
          await exit;
        }
        children.splice(children.indexOf(managed), 1);
      },
      async stopWorkersGracefully() {
        for (const managed of [...children].filter(({ name }) => name === 'worker')) {
          const child = managed.child;
          if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill('SIGTERM');
            await waitForOutput(managed, /WORKER_DRAINING/);
            await exit;
          }
          children.splice(children.indexOf(managed), 1);
        }
      },
      async beginWebShutdown() {
        const web = [...children].reverse().find(({ name }) => name === 'web');
        if (!web) throw new Error('The web process is not running.');
        if (web.child.exitCode !== null || web.child.signalCode !== null) return;
        web.child.kill('SIGTERM');
        await waitForOutput(web, /WEB_DRAINING/);
      },
      async startWorker() {
        await startWorker(true);
      },
      async close() {
        if (closed) return;
        closed = true;
        await cleanup();
      },
    };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  } finally {
    finishInitialization();
  }
}

export async function createBootstrapCode(environment: TestEnvironment): Promise<string> {
  const output = await environment.runCli(['bootstrap-token', '--json']);
  const payload: unknown = JSON.parse(output);
  if (!payload || typeof payload !== 'object' || !('code' in payload) || typeof payload.code !== 'string') {
    throw new Error('The CLI returned an invalid bootstrap token response.');
  }
  return payload.code;
}

function databaseUrlFor(adminUrl: string, databaseName: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

/** Children still running when the test process exits (a crash, an uncaught error, a runner that stops it) die with it, never orphaned. */
const runningChildren = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of runningChildren) child.kill('SIGKILL');
});

function startManaged(name: string, executable: string, args: readonly string[], env: NodeJS.ProcessEnv): ManagedProcess {
  const child = spawn(executable, [...args], {
    cwd: repositoryRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  runningChildren.add(child);
  child.once('exit', () => runningChildren.delete(child));
  const managed: ManagedProcess = { child, name, output: '' };
  child.stdout?.on('data', (chunk: Buffer) => { managed.output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { managed.output += chunk.toString(); });
  return managed;
}

async function waitForOutput(managed: ManagedProcess, pattern: RegExp, timeoutMilliseconds = 60_000): Promise<string> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMilliseconds) {
    if (pattern.test(managed.output)) return managed.output;
    if (managed.child.exitCode !== null || managed.child.signalCode !== null) {
      throw new Error(`${managed.name} exited before becoming ready. Output:\n${managed.output}`);
    }
    await delay(50);
  }
  throw new Error(`${managed.name} did not become ready within ${timeoutMilliseconds}ms. Output:\n${managed.output}`);
}

async function runProcess(
  executable: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): Promise<{ stdout: string; stderr: string }> {
  const child = spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.end(options.input);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  if (code !== 0) {
    throw new Error(`${executable} ${args.join(' ')} failed (${signal ?? code}).\n${stderr || stdout}`);
  }
  return { stdout, stderr };
}

async function stopProcesses(processes: readonly ManagedProcess[]): Promise<void> {
  for (const managed of [...processes].reverse()) {
    const child = managed.child;
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    const completed = await Promise.race([
      exit.then(() => true),
      delay(12_000).then(() => false),
    ]);
    if (!completed) {
      child.kill('SIGKILL');
      await exit;
    }
  }
}
/**
 * A free port below the range the system gives to outgoing connections (32768 and up on Linux): a restarted server takes the same
 * port again, and no connection opened meanwhile can hold it.
 */
async function allocatePort(): Promise<number> {
  for (;;) {
    const port = randomInt(20_000, 32_768);
    const server = createServer();
    const free = await new Promise<boolean>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => { if (error.code === 'EADDRINUSE') resolve(false); else reject(error); });
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (!free) continue;
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
    return port;
  }
}
