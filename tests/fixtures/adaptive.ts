import { randomUUID } from 'node:crypto';
import type { DatabaseConnection } from '../../packages/db/src/index';
import type { ProviderAnswer } from '../e2e/support/fixtb-study';

export const teach = (message: string): ProviderAnswer => ({ name: 'explain', args: {
  conceptId: 'a', intent: 'Collegare lati e area', targetIds: ['a1', 'a2'], presentation: { message },
} });

export async function admit(db: DatabaseConnection['pool'], projectId: string, targetId: string, kind: 'choice' | 'open' | 'recall' | 'matching' | 'completion' | 'binary' = 'choice') {
  const workId = randomUUID();
  const level = kind === 'open' ? 3 : kind === 'recall' ? 2 : 1;
  const common = { itemId: workId, knowledgeTarget: targetId, targetRevision: '1', level, difficultyBand: 'intermediate', estimatedDurationSeconds: 30,
    version: 1, status: 'validated', memoryMeasurement: kind === 'recall' ? 'recall' : 'none' };
  const formats = {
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
