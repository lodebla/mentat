/** The SQL condition on the exercise administration `alias`: it belongs to an assessment run (pretest, test-out) that has concluded. */
export function concludedRunTrial(alias: string): string {
  return `EXISTS (SELECT 1 FROM assessment_runs concluded_run WHERE concluded_run.id = ${alias}.assessment_run_id AND concluded_run.status = 'concluded')`;
}

/**
 * The SQL condition on the exercise administration `alias`: a question of an assessment run still waiting for its answer after its run
 * concluded («Interrompi», or a run stopped by the PRETEST migration). The row stays as it was, with no answer and no verdict; it holds
 * neither a test-out, nor the review plan, nor the roadmap panel, and it takes no answer. An active sessionless trial is an open one that
 * is not abandoned. The Tutor ignores more (`concludedRunTrial`): every sessionless trial of a concluded run, answered or not.
 */
export function abandonedTrial(alias: string): string {
  return `(${alias}.evaluation_status = 'awaiting_answer' AND ${concludedRunTrial(alias)})`;
}
