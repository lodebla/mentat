ALTER TABLE accounts
  ADD COLUMN tester_view_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN tester_view_active boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT accounts_tester_view_active_enabled
    CHECK (NOT tester_view_active OR tester_view_enabled);
