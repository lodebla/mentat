import { runSimulatedLearners } from '../packages/simulated-learners/src/index';
import { nightlyConfiguration } from '../packages/simulated-learners/src/nightly';

// I23: `tsx scripts/simulated-learners.ts nightly`, the scheduled run of the simulated learners (see packages/simulated-learners/src/nightly.ts).
if (process.argv[2] !== 'nightly') {
  console.error('Uso: tsx scripts/simulated-learners.ts nightly');
  process.exit(2);
}
const configuration = nightlyConfiguration(process.env);
if (!configuration.ok) {
  console.error(`Esecuzione notturna dei learner simulati non avviata: ${configuration.reason}.`);
  process.exit(2);
}
try {
  const report = await runSimulatedLearners(configuration.input);
  const outcomes = report.results.map((result) => `${result.rule}: ${result.outcome}`).join('; ');
  console.log(`Learner simulati: report ${report.runId} scritto in ${configuration.input.reportDirectory} (${outcomes}).`);
  for (const note of report.costNotes) console.log(`Spesa: ${note}.`);
} catch (error) {
  console.error(`Esecuzione notturna dei learner simulati non avviata o interrotta: ${error instanceof Error ? error.message : 'errore sconosciuto'}.`);
  process.exit(1);
}
