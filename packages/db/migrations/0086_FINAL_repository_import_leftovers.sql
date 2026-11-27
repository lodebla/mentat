-- FINAL (review G21): `mentat erase --project` takes the project's import rows with the cascade, so the worker's recovery could no
-- longer tell that the temporary copy of an interrupted import is abandoned. The erasure records the running imports' work ids
-- here; the worker removes their directories at its next recovery and then the row. Only ids: no content of the learner.
CREATE TABLE repository_import_leftovers (
  work_id uuid PRIMARY KEY
);
