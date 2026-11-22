ALTER TABLE game_recruitments
    ADD COLUMN creator_auto_attending INTEGER NOT NULL DEFAULT 0
        CHECK (creator_auto_attending IN (0, 1));
