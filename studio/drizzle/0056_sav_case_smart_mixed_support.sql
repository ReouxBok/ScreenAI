-- A case may retain its sensitive category while the smart agent handles the support part.
-- Only the dedicated admission can use this exception. The application separately proves
-- that each sensitive request is handed to the team before allowing any investigation.
ALTER TABLE sav.cases
  DROP CONSTRAINT sav_cases_sensitive_not_agent,
  DROP CONSTRAINT sav_cases_sensitive_not_admitted,
  ADD CONSTRAINT sav_cases_sensitive_not_agent CHECK (
    sensitivity = 'none' OR owner <> 'agent' OR (
      admission_target IS NOT DISTINCT FROM 'agent'
      AND admission_policy_revision IS NOT DISTINCT FROM 'smart-entry.v1'
      AND admission_reason IS NOT DISTINCT FROM 'admitted_smart_mixed'
    )
  ),
  ADD CONSTRAINT sav_cases_sensitive_not_admitted CHECK (
    sensitivity = 'none' OR admission_target IS DISTINCT FROM 'agent' OR (
      admission_policy_revision IS NOT DISTINCT FROM 'smart-entry.v1'
      AND admission_reason IS NOT DISTINCT FROM 'admitted_smart_mixed'
    )
  );
