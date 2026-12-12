/**
 * The SQL condition on the exercise administration `alias`: a question of an assessment run (pretest, test-out) still waiting for its
 * answer after its run concluded («Interrompi», or a run stopped by the PRETEST migration). The row stays as it was, with no answer and no
 * verdict; it holds nothing: neither the Tutor, nor a test-out, nor the review plan, nor the roadmap panel, and it takes no answer.
 * An active sessionless trial is an open one that is not abandoned.
 */
export function abandonedTrial(alias: string): string {
  return `(${alias}.evaluation_status = 'awaiting_answer' AND EXISTS (SELECT 1 FROM assessment_runs abandoned_run WHERE abandoned_run.id = ${alias}.assessment_run_id AND abandoned_run.status = 'concluded'))`;
}
