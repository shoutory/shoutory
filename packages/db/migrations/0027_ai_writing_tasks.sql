-- Four more tasks a model is asked for, and how its answer ended, so that a repeated request shows a cut answer as cut.

ALTER TABLE app.ai_calls DROP CONSTRAINT ai_calls_purpose_check;
ALTER TABLE app.ai_calls ADD CONSTRAINT ai_calls_purpose_check CHECK ((purpose IN ('rewrite', 'formal', 'casual', 'translate', 'shorten', 'adapt'))) NOT VALID;
ALTER TABLE app.ai_generations DROP CONSTRAINT ai_generations_purpose_check;
ALTER TABLE app.ai_generations ADD CONSTRAINT ai_generations_purpose_check CHECK ((purpose IN ('rewrite', 'formal', 'casual', 'translate', 'shorten', 'adapt'))) NOT VALID;

ALTER TABLE app.ai_generations ADD COLUMN finish_reason text;
ALTER TABLE app.ai_generations ADD CONSTRAINT ai_generations_finish_reason_check CHECK ((char_length(finish_reason) <= 40)) NOT VALID;

ALTER TABLE ONLY app.tenant_data_catalog NO FORCE ROW LEVEL SECURITY;

UPDATE app.tenant_data_catalog SET export_columns = array_append(export_columns, 'finish_reason')
  WHERE table_name = 'ai_generations';

ALTER TABLE ONLY app.tenant_data_catalog FORCE ROW LEVEL SECURITY;
