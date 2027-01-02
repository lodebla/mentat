import { randomUUID } from 'node:crypto';
import type { DatabaseConnection } from '../../packages/db/src/index';
import type { ProviderAnswer } from '../e2e/support/fixtb-study';

type StudyDatabase = Pick<DatabaseConnection['pool'], 'query'>;

export const teach = (message: string): ProviderAnswer => ({ name: 'explain', args: {
  conceptId: 'a', intent: 'Collegare lati e area', targetIds: ['a1', 'a2'], presentation: { message },
} });

export async function admit(db: StudyDatabase, projectId: string, targetId: string, kind: 'reserve' | 'choice' | 'open' | 'recall' | 'matching' | 'completion' | 'binary' = 'choice') {
  const workId = randomUUID();
  const level = kind === 'open' ? 3 : kind === 'recall' ? 2 : 1;
  const common = { itemId: workId, knowledgeTarget: targetId, targetRevision: '1', level, difficultyBand: 'intermediate', estimatedDurationSeconds: 30,
    version: 1, status: 'validated', memoryMeasurement: kind === 'recall' ? 'recall' : 'none' };
  const formats = {
    reserve: { type: 'true_false', prompt: 'Un triangolo ha tre lati?', options: [{ id: 'yes', text: 'Vero', correct: true }, { id: 'no', text: 'Falso', correct: false }] },
    choice: { type: 'multiple_choice', prompt: 'Qual è l’area di un quadrato di lato 3?',
      options: [{ id: 'one', text: 'Nove', correct: true }, { id: 'two', text: 'Sei', correct: false }, { id: 'three', text: 'Dodici', correct: false }] },
    binary: { type: 'true_false', prompt: 'Un rombo ha quattro lati uguali?', options: [{ id: 'yes', text: 'Vero', correct: true }, { id: 'no', text: 'Falso', correct: false }] },
    matching: { type: 'matching', prompt: 'Abbina area e perimetro alle formule.', leftItems: [{ id: 'area', text: 'Area', correctOptionId: 'product' }, { id: 'perimeter', text: 'Perimetro', correctOptionId: 'sum' }, { id: 'side', text: 'Lato', correctOptionId: 'root' }],
      rightOptions: [{ id: 'product', text: 'Prodotto' }, { id: 'sum', text: 'Somma' }, { id: 'root', text: 'Radice dell’area' }, { id: 'other', text: 'Volume' }] },
    completion: { type: 'completion', prompt: 'Il rombo ha [lati] lati.', ordered: true, spaces: [{ id: 'lati', acceptedAnswers: ['quattro'], options: [{ id: '4', text: 'quattro' }, { id: '3', text: 'tre' }, { id: '5', text: 'cinque' }] }] },
    recall: { type: 'completion', prompt: 'Come si calcola l’area del quadrato? [formula]', ordered: true,
      spaces: [{ id: 'formula', acceptedAnswers: ['lato per lato'], measurement: 'recall' }] },
    open: { type: 'open_short', prompt: 'Con 18 piastrelle, come realizzi due quadrati identici?', referenceAnswer: 'Due quadrati di lato tre, nove pezzi ciascuno.',
      evaluation: { criteria: [{ id: 'area', text: 'Ricorda come si calcola l’area.', measurement: 'recall' },
        { id: 'tile', text: 'Applica la formula a ogni quadrato.', measurement: 'application' }] } },
  };
  const item = { ...common, ...formats[kind] };
  await db.query(`INSERT INTO work_items (id,account_id,command_id,project_id,work_type,status,accepted_seq,accepted_at,completed_at)
    SELECT $1,account_id,$1,id,'prepare_exercise','completed',1,created_at,created_at FROM projects WHERE id=$2`, [workId,projectId]);
  await db.query(`INSERT INTO exercise_preparations (work_id,project_id,target_id,target_revision,target_statement,level,roadmap_version,status,item_id,final_item,completed_at)
    VALUES ($1,$2,$3,'1','Area',$4,1,'admitted',$5,$6::jsonb,now())`, [workId,projectId,targetId,level,item.itemId,JSON.stringify(item)]);
  return workId;
}

/** An admitted level-2 open question with these words and criteria. */
export async function admitOpen(db: StudyDatabase, projectId: string, targetId: string, prompt: string, criteria: readonly { id: string; text: string }[]) {
  const workId = await admit(db, projectId, targetId, 'open');
  await db.query('UPDATE exercise_preparations SET level=2, final_item=final_item || $2::jsonb WHERE work_id=$1',
    [workId, JSON.stringify({ level: 2, prompt, referenceAnswer: 'La stampante, occupata fino alla fine della stampa.', evaluation: { criteria } })]);
  return workId;
}

export async function recordStudyOutcome(db: StudyDatabase, projectId: string, accountId: string,
  source: string, when: Date, kind: 'open' | 'recall', pass = true) {
  const workId = await admit(db, projectId, source, kind);
  const id = randomUUID();
  const run = randomUUID();
  const evaluation = randomUUID();
  const answer = { kind: 'answer', response: kind === 'open' ? { type: 'open_short', text: 'Nove pezzi' }
    : { type: 'completion', answers: [{ spaceId: 'formula', value: pass ? 'lato per lato' : 'lato più lato' }] } };
  await db.query(`INSERT INTO exercise_administrations (id,account_id,project_id,item,target_id,target_revision,shown_at,target_statement,
    evaluation_status,answer,answered_at,answer_event_id,difficulty_status,perceived_difficulty,difficulty_reported_at)
    SELECT $1,$2,project_id,final_item,target_id,target_revision,$3,'Area','evaluated',$4,$3,$5,'recorded','easy',$3 FROM exercise_preparations WHERE work_id=$6`,
  [id,accountId,when,answer,randomUUID(),workId]);
  await db.query(`INSERT INTO work_items (id,account_id,command_id,project_id,work_type,status,accepted_seq,accepted_at,completed_at)
    VALUES ($1,$2,$1,$3,'evaluate_exercise','completed',1,$4,$4)`, [evaluation,accountId,projectId,when]);
  await db.query(`INSERT INTO exercise_evaluation_runs (id,exercise_id,work_id,cycle_number,status,created_at,closed_at)
    VALUES ($1,$2,$3,1,'evaluated',$4,$4)`, [run,id,evaluation,when]);
  const evidenceId = randomUUID();
  await db.query(`INSERT INTO exercise_evidences (id,exercise_id,evaluation_run_id,account_id,project_id,target_id,target_revision,outcome,
    criteria,detail,answered_at,engine_version,policy_version,created_at,recall_outcome,fsrs_rating,recall_rule_version,scheduler_policy_version)
    SELECT $1,$2,$3,$4,p.id,$5,'1',$6,'[]','{}',$7,'seeded','seeded',$7,$8,$9,m.recall_rule_version,m.version
    FROM projects p JOIN memory_policies m ON m.version=p.memory_policy_version WHERE p.id=$10`,
  [evidenceId,id,run,accountId,source,pass ? 'pass' : 'fail',when,kind === 'open' ? 'not_measured' : pass ? 'success' : 'failure',
    kind === 'open' ? null : pass ? 3 : 1,projectId]);
  if (kind === 'open') {
    await db.query(`INSERT INTO study_target_links (work_id,project_id,target_id,target_revision,probability,confirmed_at) VALUES ($1,$2,'a1','1',0.98,$3)`, [workId,projectId,new Date(when.getTime()-1)]);
    await db.query(`INSERT INTO study_credits (id,evidence_id,work_id,target_id) VALUES ($1,$2,$3,'a1')`, [randomUUID(),evidenceId,workId]);
  }
}
