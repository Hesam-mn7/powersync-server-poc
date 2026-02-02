CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  productname TEXT NOT NULL,
  productcode TEXT NOT NULL DEFAULT ''
);

-- DO $$
-- BEGIN
--   IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'powersync') THEN
--     BEGIN
--       ALTER PUBLICATION powersync ADD TABLE products;
--     EXCEPTION
--       WHEN duplicate_object THEN
--         NULL;
--     END;
--   END IF;
-- END$$;
