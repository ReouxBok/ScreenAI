-- Reverse the 0056 constraints atomically. The caller must wrap this file in a transaction.
-- Keep the sensitive classification, case body, journal and effect ledger. Invalidate
-- the mixed admission and any claim, including on cases already taken by a person.
LOCK TABLE sav.cases IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM sav.cases
    WHERE sensitivity <> 'none' AND admission_target = 'agent' AND claim_until > now()) THEN
    RAISE EXCEPTION 'SAV_SMART_MIXED_ACTIVE_CLAIM';
  END IF;
END;
$$;
--> statement-breakpoint
UPDATE sav.cases
SET owner = CASE WHEN owner = 'agent' THEN 'human' ELSE owner END,
    phase = CASE WHEN owner = 'agent' THEN 'human_owned' ELSE phase END,
    admission_target = NULL,
    admission_reason = NULL,
    admission_policy_revision = NULL,
    admission_version = NULL,
    admission_decided_at = NULL,
    admission_ciphertext = NULL,
    claim_token = NULL,
    claim_version = NULL,
    claim_holder = NULL,
    claim_until = NULL,
    version = version + 1,
    updated_at = now()
WHERE sensitivity <> 'none' AND admission_target = 'agent';
--> statement-breakpoint
ALTER TABLE sav.cases
  DROP CONSTRAINT sav_cases_sensitive_not_agent,
  DROP CONSTRAINT sav_cases_sensitive_not_admitted,
  ADD CONSTRAINT sav_cases_sensitive_not_agent CHECK (sensitivity = 'none' OR owner <> 'agent'),
  ADD CONSTRAINT sav_cases_sensitive_not_admitted CHECK (sensitivity = 'none' OR admission_target IS DISTINCT FROM 'agent');
