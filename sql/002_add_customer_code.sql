DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'customers'
      AND column_name = 'customercode'
  ) THEN
    ALTER TABLE customers
      ADD COLUMN customercode TEXT NOT NULL DEFAULT '';
  END IF;
END$$;
