-- Opt-out state and the welcome-sent marker.
-- The 001 state constraint is unnamed, so find its generated name instead of assuming it.
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
     WHERE con.conrelid = 'conversations'::regclass AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%state%'
  LOOP
    EXECUTE format('ALTER TABLE conversations DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE conversations
  ADD CONSTRAINT conversations_state_check CHECK (state IN ('bot','human','closed','opted_out'));
ALTER TABLE conversations ADD COLUMN welcomed_at TIMESTAMPTZ NULL;
