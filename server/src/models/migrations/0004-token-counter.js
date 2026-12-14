// v4 token counter: single-row monotonic counter for automatic token
// numbers (format A1..A999, B1..B999, ..., Z999). Seeded once from the
// highest existing well-formed token; existing token numbers are read,
// never modified. Custom-format tokens are ignored by the seed.
async function up(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS token_counter (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      letter VARCHAR(1) NOT NULL,
      token_number INTEGER NOT NULL CHECK (token_number >= 0),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const seed = await client.query(`
    WITH parsed AS (
      SELECT substring(token_no, 1, 1) AS letter,
             CAST(substring(token_no FROM 2) AS INTEGER) AS num
      FROM tokens
      WHERE token_no ~ '^[A-Z][0-9]+$'
    ), ranked AS (
      SELECT letter, MAX(num) AS num FROM parsed GROUP BY letter
    )
    SELECT letter, num FROM ranked ORDER BY letter DESC LIMIT 1
  `);

  const seedLetter = seed.rows[0]?.letter || 'A';
  const seedNumber = seed.rows[0] ? Number(seed.rows[0].num) : 0;

  await client.query(
    `INSERT INTO token_counter (id, letter, token_number)
     VALUES (1, $1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [seedLetter, seedNumber]
  );

  // Same updated_at behaviour as every other table (v3 pattern).
  await client.query(`
    CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
    BEGIN
      NEW.updated_at = CURRENT_TIMESTAMP;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_token_counter_set_updated_at' AND tgrelid = 'token_counter'::regclass
      ) THEN
        CREATE TRIGGER trg_token_counter_set_updated_at
        BEFORE UPDATE ON token_counter
        FOR EACH ROW EXECUTE FUNCTION set_updated_at();
      END IF;
    END $$`
  );
}

module.exports = { version: 4, name: 'token-counter', up };
