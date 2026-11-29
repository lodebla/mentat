ALTER TABLE projects RENAME COLUMN name TO topic;
ALTER TABLE projects ADD COLUMN goal jsonb;
ALTER TABLE projects ADD CONSTRAINT projects_goal_shape_check CHECK (
  goal IS NULL OR (
    jsonb_typeof(goal) = 'object'
    AND jsonb_typeof(goal -> 'expectedKnowledge') = 'string'
    AND jsonb_typeof(goal -> 'expectedCapabilities') = 'string'
  )
);
