-- SHARE: the administrator's personal provider link (the ChatGPT subscription) also serves the accounts that have not linked their
-- own, unless the administrator turns this off. No row: extended, the default. Instance API keys and endpoints are not concerned:
-- they already serve every account.
CREATE TABLE provider_sharing (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  extend_to_accounts boolean NOT NULL
);
