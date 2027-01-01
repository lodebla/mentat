// G22: the security matrix (`docs/security-matrix.md`) cannot fall behind the product. Every cited test exists with that exact title,
// every HTTP route of the web app (API routes and pages, each method) has its row, a control is «coperta» only with a test that
// exercises it, and the declared access of every route is checked against the running server (real web, worker and database):
// no session, a learner on the administrator's routes, a learner on someone else's real project, an ordinary learner on the routes
// of the tester view and of the test account.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const MATRIX = 'docs/security-matrix.md';
const APP = 'apps/web/app';
const SELF = 'tests/G22-security-matrix.test.ts';
const UNAUTHENTICATED_TITLE = 'ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login';
const ADMIN_TITLE = 'ogni rotta dell’amministratore risponde 403 alla sessione di un learner';
const OTHER_ACCOUNT_TITLE = 'rifiuta il progetto altrui con 404 o 403, oppure con 400 per i comandi senza dati';
const TESTER_TITLE = 'ogni rotta della vista tester e dell’account di prova respinge un learner ordinario con 403 o 404';
const ACCESS = ['pubblica', 'sessione', 'amministratore', 'vista tester', 'account di prova'] as const;
type Access = (typeof ACCESS)[number];
/** «Altro account»: proved 404/403 on a real project of another learner, not provable that way (the body is validated first), not a project route. */
const OTHER_ACCOUNT = ['404/403', 'non coperta', '—'] as const;
const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

interface RouteRow { readonly route: string; readonly method: string; readonly access: Access; readonly otherAccount: string; readonly proofs: string }

// A citation is `<file>.test.ts › <title>` (vitest) or `<file>.spec.ts › <title>` (Playwright); several citations in one cell are
// separated by `<br>` (titles may contain `;`).
const citationPattern = /([\w./-]+\.(?:test|spec)\.ts) › ([^|`]+?)(?=\s*(?:\||<br>|$))/g;
const cells = (line: string) => line.split('|').slice(1, -1).map((cell) => cell.trim());

/** The rows of the table under `## <heading>` (header and separator excluded). */
function table(markdown: string, heading: string): string[][] {
  const section = new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(markdown)?.[1] ?? '';
  return section.split('\n').filter((line) => line.startsWith('|')).slice(2).map(cells);
}

/** Every route of the web app: `route.ts` with its exported methods, `page.tsx` as GET. */
function productRoutes(): { route: string; method: string; page: boolean }[] {
  const routes: { route: string; method: string; page: boolean }[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const route = directory.slice(APP.length).replace(/\/\([^)]+\)/g, '') || '/';
      if (entry.name === 'route.ts') {
        for (const [, method] of readFileSync(path, 'utf8').matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) routes.push({ route, method: method!, page: false });
      } else if (entry.name === 'page.tsx') {
        routes.push({ route, method: 'GET', page: true });
      }
    }
  };
  walk(APP);
  return routes;
}

/** A route of one project: the learner's session on another learner's project must not reach it. */
const projectScoped = (row: Pick<RouteRow, 'route' | 'access'>) => row.access === 'sessione' && row.route.includes('[projectId]');

function routeRows(): RouteRow[] {
  return table(readFileSync(MATRIX, 'utf8'), 'Rotte HTTP').map(([route, method, access, otherAccount, proofs]) => ({ route: route!, method: method!, access: access as Access, otherAccount: otherAccount ?? '', proofs: proofs ?? '' }));
}

/** The empty command body reaches validation, not the owner check. A lost session or a redirect proves neither. */
function matchesProjectProbe(row: RouteRow, status: number): boolean {
  if (row.otherAccount === '404/403') return status === 403 || status === 404;
  return row.otherAccount === 'non coperta' && row.method === 'POST' && row.route.includes('/commands/') && status === 400;
}

describe('G22: matrice di sicurezza', () => {
  it('cita solo prove esistenti, col titolo esatto e senza sostituti dei gestori interni', () => {
    const markdown = readFileSync(MATRIX, 'utf8');
    const citations = [...markdown.matchAll(citationPattern)];
    expect(citations.length).toBeGreaterThan(0);
    const missing = citations.flatMap(([, file, title]) => {
      if (!existsSync(file!)) return [`${file} (file assente)`];
      const source = readFileSync(file!, 'utf8');
      const quoted = `'${title!.trim()}'`;
      if (!source.includes(quoted)) return [`${file} › ${title} (titolo assente)`];
      if (['.skip(', '.todo(', '.fails('].some((modifier) => source.includes(`${modifier}${quoted}`))) return [`${file} › ${title} (prova saltata)`];
      // Checked per file: a stand-in hidden in an imported helper, or a direct database write, escapes this check (see the document).
      if (/\bvi\.(?:mock|doMock|spyOn|stubGlobal|mocked)\(/.test(source)) return [`${file} (sostituisce moduli interni)`];
      return [];
    });
    expect(missing).toEqual([]);
  });

  it('dichiara coperto un controllo solo con una prova, e scoperto senza', () => {
    const controls = table(readFileSync(MATRIX, 'utf8'), 'Controlli');
    expect(controls.length).toBeGreaterThan(0);
    const wrong = controls.flatMap(([control, , , state, proofs]) => {
      const count = [...(proofs ?? '').matchAll(citationPattern)].length;
      if (state === 'coperta' && count > 0) return [];
      if (state === 'non coperta' && count === 0 && /\S/.test(proofs ?? '')) return [];
      return [`${control}: stato «${state}» con ${count} prove`];
    });
    expect(wrong).toEqual([]);
  });

  it('elenca ogni rotta HTTP del prodotto, una riga per metodo, e nessuna rotta che non esiste', () => {
    const product = productRoutes().map(({ route, method }) => `${method} ${route}`).sort();
    const rows = routeRows();
    const listed = rows.map(({ route, method }) => `${method} ${route}`).sort();
    expect(new Set(listed).size, 'righe duplicate').toBe(listed.length);
    expect(listed).toEqual(product);
    const wrong = rows.flatMap((row) => {
      const name = `${row.method} ${row.route}`;
      if (!ACCESS.includes(row.access)) return [`${name}: accesso «${row.access}»`];
      if (!(OTHER_ACCOUNT as readonly string[]).includes(row.otherAccount)) return [`${name}: altro account «${row.otherAccount}»`];
      if (projectScoped(row) === (row.otherAccount === '—')) return [`${name}: altro account «${row.otherAccount}» per una rotta ${projectScoped(row) ? 'di un progetto' : 'non di un progetto'}`];
      const proofs = [...row.proofs.matchAll(citationPattern)].map(([, file, title]) => `${file} › ${title!.trim()}`);
      if (row.access === 'pubblica') return proofs.length > 0 || row.proofs === 'non coperta' ? [] : [`${name}: prove`];
      const needed = [
        `${SELF} › ${UNAUTHENTICATED_TITLE}`,
        ...(row.access === 'amministratore' ? [`${SELF} › ${ADMIN_TITLE}`] : []),
        ...(row.access === 'vista tester' || row.access === 'account di prova' ? [`${SELF} › ${TESTER_TITLE}`] : []),
        ...(row.otherAccount === '404/403' ? [`${SELF} › ${OTHER_ACCOUNT_TITLE}`] : []),
      ];
      return needed.every((proof) => proofs.includes(proof)) ? [] : [`${name}: manca la prova d’accesso`];
    });
    expect(wrong).toEqual([]);
  });

  describe('accesso dichiarato, sul server reale', () => {
    let environment: TestEnvironment;
    let admin: MentatClient;
    let learnerCookie = '';
    let ownerProjectId = '';
    let learnerProjectId = '';

    /** A session cookie, and a client that sends it. */
    async function session(identifier: string, password: string): Promise<{ cookie: string; client: MentatClient }> {
      const login = await fetch(`${environment.baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }),
      });
      if (login.status !== 200) throw new Error(`login ${identifier}: ${login.status}`);
      const cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
      const client = new MentatClient({
        baseUrl: environment.baseUrl!,
        fetch: (input, init = {}) => {
          const headers = new Headers(init.headers);
          headers.set('cookie', cookie);
          return fetch(input, { ...init, headers });
        },
      });
      return { cookie, client };
    }

    /** A real project of the learner, ready (created by the real worker). */
    async function readyProject(client: MentatClient, topic: string): Promise<string> {
      const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
      await vi.waitFor(async () => {
        if ((await client.getProject(projectId)).status !== 'ready') throw new Error(`project ${topic} is not ready`);
      }, { timeout: 60_000, interval: 250 });
      return projectId;
    }

    beforeAll(async () => {
      environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
      let adminCookie = '';
      admin = new MentatClient({
        baseUrl: environment.baseUrl!,
        fetch: async (input, init = {}) => {
          const headers = new Headers(init.headers);
          if (adminCookie) headers.set('cookie', adminCookie);
          const response = await fetch(input, { ...init, headers });
          adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? adminCookie;
          return response;
        },
      });
      await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'g22-admin@example.test', username: 'amministratore', password: 'a-long-g22-admin-password', birthYear: 1985 });
      await admin.createAccount({ email: 'g22-learner@example.test', username: 'learner', password: 'a-long-g22-learner-password', birthYear: 1994 });
      await admin.createAccount({ email: 'g22-owner@example.test', username: 'titolare', password: 'a-long-g22-owner-password', birthYear: 1990 });
      const learner = await session('g22-learner@example.test', 'a-long-g22-learner-password');
      const owner = await session('g22-owner@example.test', 'a-long-g22-owner-password');
      learnerCookie = learner.cookie;
      ownerProjectId = await readyProject(owner.client, 'Progetto del titolare');
      learnerProjectId = await readyProject(learner.client, 'Progetto del learner');
    }, 240_000);

    afterAll(async () => {
      await environment?.close();
    }, 60_000);

    /** Supply required query parameters so a missing value cannot mask the project access check. */
    const QUERIES: Record<string, string> = {
      '/api/projects/[projectId]/coding': `?sessionId=${PLACEHOLDER_ID}&artifactId=${PLACEHOLDER_ID}`,
      '/api/projects/[projectId]/memory': '?atSeq=0',
      '/api/projects/[projectId]/repository/files': '?path=README.md',
      '/api/projects/[projectId]/tester/trace': `?sessionId=${PLACEHOLDER_ID}`,
      '/api/projects/[projectId]/tester/trace/download': `?sessionId=${PLACEHOLDER_ID}`,
      '/api/projects/[projectId]/waiting-practice': `?sessionId=${PLACEHOLDER_ID}`,
    };

    /** The route called with the given project in `[projectId]`, a placeholder in any other parameter, and the given JSON body. */
    async function call(row: RouteRow, cookie?: string, projectId = PLACEHOLDER_ID, body: unknown = {}): Promise<{ status: number; location: string | null }> {
      const headers = new Headers({ origin: environment.baseUrl! });
      if (cookie) headers.set('cookie', cookie);
      if (row.method !== 'GET') headers.set('content-type', 'application/json');
      const path = row.route.replace(/\[projectId\]/g, projectId).replace(/\[version\]/g, '1').replace(/\[[^\]]+\]/g, PLACEHOLDER_ID) + (QUERIES[row.route] ?? '');
      const response = await fetch(`${environment.baseUrl}${path}`, { method: row.method, headers, redirect: 'manual', ...(row.method === 'GET' ? {} : { body: JSON.stringify(body) }) });
      await response.body?.cancel();
      return { status: response.status, location: response.headers.get('location') };
    }

    it(UNAUTHENTICATED_TITLE, async () => {
      const pages = new Set(productRoutes().filter(({ page }) => page).map(({ route }) => route));
      const wrong: string[] = [];
      for (const row of routeRows()) {
        const { status, location } = await call(row);
        if (pages.has(row.route)) {
          const redirected = status >= 300 && status < 400 && /\/login\b/.test(location ?? '');
          if (row.access === 'pubblica' ? status !== 200 : !redirected) wrong.push(`${row.method} ${row.route} (${row.access}): ${status} ${location ?? ''}`.trim());
        } else if (row.access !== 'pubblica' && status !== 401) {
          wrong.push(`${row.method} ${row.route} (${row.access}): ${status}`);
        }
      }
      expect(wrong).toEqual([]);
    }, 300_000);

    it(ADMIN_TITLE, async () => {
      const wrong: string[] = [];
      for (const row of routeRows().filter(({ access }) => access === 'amministratore')) {
        const { status } = await call(row, learnerCookie);
        if (status !== 403) wrong.push(`${row.method} ${row.route}: ${status}`);
      }
      expect(wrong).toEqual([]);
    }, 300_000);

    it('solo l’amministratore può leggere i fornitori dei plugin', async () => {
      // A 403 alone would also pass for a service closed to everyone. The SDK validates the administrator's response.
      await expect(admin.getPluginProviders()).resolves.toEqual(expect.any(Array));
      const route = routeRows().find((row) => row.route === '/api/models/plugin-providers' && row.method === 'GET')!;
      expect((await call(route, learnerCookie)).status).toBe(403);
    });

    it(OTHER_ACCOUNT_TITLE, async () => {
      const wrong: string[] = [];
      for (const row of routeRows().filter(projectScoped)) {
        const { status } = await call(row, learnerCookie, ownerProjectId);
        if (!matchesProjectProbe(row, status)) wrong.push(`${row.method} ${row.route}: ${status}, dichiarata «${row.otherAccount}»`);
      }
      expect(wrong).toEqual([]);
    }, 300_000);

    it(TESTER_TITLE, async () => {
      // Valid bodies, so that the answer is the access check and not the validation of the request.
      const bodies: Record<string, unknown> = {
        'PATCH /api/account/tester-view': { active: true },
        'POST /api/commands/advance_test_clock': { commandId: newCommandId(), days: 1 },
        'POST /api/commands/reset_test_project': { commandId: newCommandId(), projectId: learnerProjectId },
        'POST /api/commands/simulate_provider_outcome': { commandId: newCommandId(), projectId: learnerProjectId, role: 'tutor', outcome: 'provider_failure' },
      };
      const wrong: string[] = [];
      for (const row of routeRows().filter(({ access }) => access === 'vista tester' || access === 'account di prova')) {
        // The learner's own project: the refusal comes from the tester view or the test account, not from the owner check.
        const { status } = await call(row, learnerCookie, learnerProjectId, bodies[`${row.method} ${row.route}`] ?? {});
        if (status !== 403 && status !== 404) wrong.push(`${row.method} ${row.route} (${row.access}): ${status}`);
      }
      expect(wrong).toEqual([]);
    }, 300_000);
  });
});
