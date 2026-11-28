import { Pool } from 'pg';

/**
 * Test preparation: every account created in this database answers «Non ora» to the V10 box, as a learner would at its first session,
 * so the Tutor's first turn starts at once. The e2e runner applies it to the database of each spec (except V10's); a spec that starts its
 * own instance applies it to that database.
 */
export async function answerReturnPlanForNewAccounts(databaseUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(`
      CREATE FUNCTION e2e_decline_return_plan() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO learner_return_plans (account_id, decision, updated_at) VALUES (NEW.id, 'declined', NEW.created_at) ON CONFLICT DO NOTHING;
        RETURN NEW;
      END $$;
      CREATE TRIGGER e2e_decline_return_plan AFTER INSERT ON accounts FOR EACH ROW EXECUTE FUNCTION e2e_decline_return_plan();`);
  } finally {
    await pool.end();
  }
}
