-- FIXV08: a delivery the channel refused for a reason a retry cannot fix (keys or contact of the instance, a subscription the service
-- will never accept) spends its day like one of unknown outcome, and never counts as unanswered. The code of a failed or refused
-- delivery is kept for Diagnostica; it never holds an address or an endpoint.
ALTER TABLE reminder_deliveries DROP CONSTRAINT reminder_deliveries_status_check;
ALTER TABLE reminder_deliveries ADD CONSTRAINT reminder_deliveries_status_check CHECK (status IN ('sending', 'sent', 'failed', 'refused'));
ALTER TABLE reminder_deliveries ADD COLUMN failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[A-Z0-9_]{1,64}$');

-- The command log keeps a fingerprint of a push subscription instead of its endpoint and keys: a removed subscription leaves nothing
-- that could still reach the browser. Same fingerprint as `setPushSubscription`, so a retry of an earlier command still replays.
UPDATE learner_commands
SET payload = jsonb_build_object(
  'permission', payload->'permission',
  'subscription', CASE
    WHEN jsonb_typeof(payload->'subscription') = 'object' THEN to_jsonb(encode(sha256(convert_to(
      (payload->'subscription'->>'endpoint') || E'\n' || (payload->'subscription'->'keys'->>'p256dh') || E'\n' || (payload->'subscription'->'keys'->>'auth'),
      'UTF8')), 'hex'))
    ELSE 'null'::jsonb
  END)
WHERE command_type = 'set_push_subscription';
