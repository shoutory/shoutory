-- shoutory:no-transaction
-- One provider identity belongs to one account row: the auth library finds the row and then creates it, so two
-- callbacks at once could otherwise make two.
CREATE UNIQUE INDEX CONCURRENTLY account_provider_account_key ON auth.account (provider_id, account_id);
