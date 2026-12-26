ALTER TABLE tutor_entries
  ADD COLUMN critic_move text,
  ADD COLUMN critic_choice_id uuid REFERENCES tutor_entries(id),
  ADD CONSTRAINT critic_entry CHECK ((
    CASE
      WHEN critic_move IS NULL THEN critic_choice_id IS NULL
      WHEN author='learner' THEN teach_back = '{"strategy":"critico"}'::jsonb AND
        CASE WHEN critic_choice_id IS NULL THEN critic_move='choice'
             ELSE critic_choice_id <> id AND critic_move IN ('criterio','confronto','dato','nesso','termine','limite') END
      WHEN author='tutor' THEN teach_back->>'role'='critico' AND critic_choice_id IS NULL AND
        critic_move IN ('invito','riformula','criterio','confronto','dato','nesso','termine','limite','motivata','aperta')
    END
  ) IS TRUE);

CREATE INDEX tutor_entries_critic_choice ON tutor_entries(critic_choice_id) WHERE critic_choice_id IS NOT NULL;
