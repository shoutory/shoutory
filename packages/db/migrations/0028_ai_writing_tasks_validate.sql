-- the assistant's tasks checked against the rows that are already there

ALTER TABLE app.ai_calls VALIDATE CONSTRAINT ai_calls_purpose_check;
ALTER TABLE app.ai_generations VALIDATE CONSTRAINT ai_generations_purpose_check;
ALTER TABLE app.ai_generations VALIDATE CONSTRAINT ai_generations_finish_reason_check;
