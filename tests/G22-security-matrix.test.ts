// G22: the security matrix (`docs/security-matrix.md`) cannot fall behind the product. Every cited test exists with that exact title,
// every HTTP route of the web app (API routes and pages, each method) has its row, a control is «coperta» only with a test that
// exercises it, and the declared access of every route is checked against the running server (real web process and database).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const MATRIX = 'docs/security-matrix.md';
const APP = 'apps/web/app';
const SELF = 'tests/G22-security-matrix.test.ts';
const UNAUTHENTICATED_TITLE = 'ogni rotta riservata risponde 401 senza sessione e ogni pagina riservata rimanda al login';
const ADMIN_TITLE = 'ogni rotta dell’amministratore risponde 403 alla sessione di un learner';
const ACCESS = ['pubblica', 'sessione', 'amministratore'] as const;
type Access = (typeof ACCESS)[number];
const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';

interface RouteRow { readonly route: string; readonly method: string; readonly access: Access; readonly proofs: string }

// A citation is `<file>.test.ts › <exact title>`; several citations in one cell are separated by `<br>` (titles may contain `;`).
const citationPattern = /([\w./-]+\.test\.ts) › ([^|`]+?)(?=\s*(?:\||<br>|$))/g;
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

function routeRows(): RouteRow[] {
  return table(readFileSync(MATRIX, 'utf8'), 'Rotte HTTP').map(([route, method, access, proofs]) => ({ route: route!, method: method!, access: access as Access, proofs: proofs ?? '' }));
}

describe('G22: matrice di sicurezza', () => {
  it('cita solo prove esistenti, col titolo esatto e senza sostituti dei gestori interni', () => {
    const markdown = readFileSync(MATRIX, 'utf8');
    const citations = [...markdown.matchAll(citationPattern)];
    expect(citations.length).toBeGreaterThan(0);
    const missing = citations.flatMap(([, file, title]) => {
      if (!existsSync(file!)) return [`${file} (file assente)`];
      const source = readFileSync(file!, 'utf8');
      if (!source.includes(`'${title!.trim()}'`)) return [`${file} › ${title} (titolo assente)`];
      if (/vi\.mock\(|vi\.spyOn\(/.test(source)) return [`${file} (sostituisce moduli interni)`];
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
      if (!ACCESS.includes(row.access)) return [`${row.method} ${row.route}: accesso «${row.access}»`];
      const proofs = [...row.proofs.matchAll(citationPattern)].map(([, file, title]) => `${file} › ${title!.trim()}`);
      if (row.access === 'pubblica') return proofs.length > 0 || row.proofs === 'non coperta' ? [] : [`${row.method} ${row.route}: prove`];
      const needed = [`${SELF} › ${UNAUTHENTICATED_TITLE}`, ...(row.access === 'amministratore' ? [`${SELF} › ${ADMIN_TITLE}`] : [])];
      return needed.every((proof) => proofs.includes(proof)) ? [] : [`${row.method} ${row.route}: manca la prova d’accesso`];
    });
    expect(wrong).toEqual([]);
  });

  describe('accesso dichiarato, sul server reale', () => {
    let environment: TestEnvironment;
    let learnerCookie = '';

    beforeAll(async () => {
      environment = await createTestEnvironment({ startWeb: true, startWorker: false, allowUsernames: true });
      let adminCookie = '';
      const admin = new MentatClient({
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
      const login = await fetch(`${environment.baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'g22-learner@example.test', password: 'a-long-g22-learner-password' }),
      });
      expect(login.status).toBe(200);
      learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    }, 240_000);

    afterAll(async () => {
      await environment?.close();
    }, 60_000);

    async function call(row: RouteRow, cookie?: string): Promise<{ status: number; location: string | null }> {
      const headers = new Headers({ origin: environment.baseUrl! });
      if (cookie) headers.set('cookie', cookie);
      if (row.method !== 'GET') headers.set('content-type', 'application/json');
      const path = row.route.replace(/\[version\]/g, '1').replace(/\[[^\]]+\]/g, PLACEHOLDER_ID);
      const response = await fetch(`${environment.baseUrl}${path}`, { method: row.method, headers, redirect: 'manual', ...(row.method === 'GET' ? {} : { body: '{}' }) });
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
  });
});
