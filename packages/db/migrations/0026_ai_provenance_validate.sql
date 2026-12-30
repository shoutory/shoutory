-- the keys of the answers and the shape of the mark checked against the rows that are already there

ALTER TABLE app.ai_generations VALIDATE CONSTRAINT ai_generations_workspace_fkey;
ALTER TABLE app.ai_generations VALIDATE CONSTRAINT ai_generations_principal_fkey;
ALTER TABLE app.ai_generations VALIDATE CONSTRAINT ai_generations_accepted_by_fkey;
ALTER TABLE app.post_variants VALIDATE CONSTRAINT post_variants_ai_assisted_check;
