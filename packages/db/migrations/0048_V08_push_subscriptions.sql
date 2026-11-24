-- V08: the browser push permission and the single push subscription of each learner. The subscription belongs to its account only; an
-- endpoint registered again by another account moves to it. Removing it disables the push channel without touching the email.
CREATE TABLE learner_push_subscriptions (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('default', 'granted', 'denied')),
  endpoint text UNIQUE,
  p256dh text,
  auth text,
  updated_at timestamptz NOT NULL,
  CHECK ((endpoint IS NULL) = (p256dh IS NULL) AND (endpoint IS NULL) = (auth IS NULL)),
  CHECK (endpoint IS NULL OR permission = 'granted')
);
