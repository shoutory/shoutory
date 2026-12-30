-- the keys of the usage tables checked against the rows that are already there

ALTER TABLE app.workspace_ai_settings VALIDATE CONSTRAINT workspace_ai_settings_workspace_fkey;
ALTER TABLE app.ai_workspace_counters VALIDATE CONSTRAINT ai_workspace_counters_workspace_fkey;
ALTER TABLE app.ai_calls VALIDATE CONSTRAINT ai_calls_workspace_fkey;
ALTER TABLE app.ai_calls VALIDATE CONSTRAINT ai_calls_credential_fkey;
ALTER TABLE app.ai_calls VALIDATE CONSTRAINT ai_calls_profile_fkey;
ALTER TABLE app.ai_calls VALIDATE CONSTRAINT ai_calls_principal_fkey;
