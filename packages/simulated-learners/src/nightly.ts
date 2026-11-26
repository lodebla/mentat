import { readLimits, type InstanceLimits } from '../../instance/src/limits';
import { SIMULATED_SCENARIOS, type SimulatedLearnersInput } from './index';

/**
 * I23: the nightly run of the simulated learners, from the environment. It never starts by itself: recurring consumption of a real LLM
 * needs `MENTAT_SIMULATED_LEARNERS_ENABLED=1`, and the endpoint and credentials of the separate test instance and of the learner's model
 * must be configured beforehand. The learner's model is a real LLM, remote or local (an OpenAI-compatible endpoint over HTTP or HTTPS, a
 * local model included): the controlled provider of the tests is refused for what it is, a process of a test environment
 * (`MENTAT_TEST_MODE=1`, the mode in which the test harness runs its controlled provider at the pi-ai boundary). The account is a test
 * account with its own credentials (the run refuses any other); never an OAuth login of a real account, and never the separate suite of
 * the role verifications.
 */
export type NightlyConfiguration = { readonly ok: true; readonly input: SimulatedLearnersInput } | { readonly ok: false; readonly reason: string };

const REQUIRED = {
  MENTAT_SIMULATED_LEARNERS_BASE_URL: 'l’indirizzo dell’istanza di test',
  MENTAT_SIMULATED_LEARNERS_EMAIL: 'l’email dell’account di prova',
  MENTAT_SIMULATED_LEARNERS_PASSWORD: 'la password dell’account di prova',
  MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: 'l’endpoint del modello del learner',
  MENTAT_SIMULATED_LEARNERS_MODEL: 'il modello del learner',
  MENTAT_SIMULATED_LEARNERS_API_KEY: 'la chiave API del modello del learner',
  MENTAT_SIMULATED_LEARNERS_REPORT_DIR: 'la cartella dei report',
} as const;

/** `limits.simulatedLearnersSpendCapUsd` caps what the learner's model may spend in one run. */
export function nightlyConfiguration(environment: Readonly<Record<string, string | undefined>>, limits: Pick<InstanceLimits, 'simulatedLearnersSpendCapUsd'> = readLimits()): NightlyConfiguration {
  if (environment.MENTAT_SIMULATED_LEARNERS_ENABLED !== '1') {
    return { ok: false, reason: 'il consumo ricorrente non è attivato (MENTAT_SIMULATED_LEARNERS_ENABLED=1)' };
  }
  const missing = Object.entries(REQUIRED).filter(([name]) => !environment[name]?.trim()).map(([name, label]) => `${label} (${name})`);
  if (missing.length > 0) return { ok: false, reason: `manca la configurazione: ${missing.join(', ')}` };
  const value = (name: keyof typeof REQUIRED) => environment[name]!.trim();
  let endpoint: URL;
  let instance: URL;
  try {
    endpoint = new URL(value('MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT'));
    instance = new URL(value('MENTAT_SIMULATED_LEARNERS_BASE_URL'));
  } catch {
    return { ok: false, reason: 'un indirizzo configurato non è un URL valido' };
  }
  if (environment.MENTAT_TEST_MODE === '1') {
    return { ok: false, reason: 'in modalità di test (MENTAT_TEST_MODE=1) il modello è il provider controllato dei test: un provider fittizio non è ammesso per il notturno' };
  }
  for (const [url, what] of [[endpoint, 'il modello del learner'], [instance, 'l’istanza di test']] as const) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, reason: `${what} deve essere raggiunto in HTTP o HTTPS` };
  }
  const scenarios = environment.MENTAT_SIMULATED_LEARNERS_SCENARIOS?.trim()
    ? environment.MENTAT_SIMULATED_LEARNERS_SCENARIOS.split(',').map((entry) => entry.trim()).filter(Boolean)
    : Object.keys(SIMULATED_SCENARIOS);
  const projectId = environment.MENTAT_SIMULATED_LEARNERS_PROJECT_ID?.trim();
  return {
    ok: true,
    input: {
      baseUrl: instance.toString().replace(/\/$/, ''),
      account: { email: value('MENTAT_SIMULATED_LEARNERS_EMAIL'), password: value('MENTAT_SIMULATED_LEARNERS_PASSWORD') },
      learnerModel: { endpoint: endpoint.toString().replace(/\/$/, ''), model: value('MENTAT_SIMULATED_LEARNERS_MODEL'), apiKey: value('MENTAT_SIMULATED_LEARNERS_API_KEY') },
      scenarios,
      reportDirectory: value('MENTAT_SIMULATED_LEARNERS_REPORT_DIR'),
      spendCapUsd: limits.simulatedLearnersSpendCapUsd,
      ...(projectId ? { projectId } : {}),
    },
  };
}
