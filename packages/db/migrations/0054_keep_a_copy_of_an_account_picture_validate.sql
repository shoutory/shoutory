-- the key of a kept picture checked against the rows that are already there

ALTER TABLE app.channels VALIDATE CONSTRAINT channels_picture_key_check;
