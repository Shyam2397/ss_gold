// v3 updated_at triggers: every table with an updated_at column gets a
// BEFORE UPDATE trigger that stamps the row automatically, so updated_at is
// reliable regardless of which controller touched the row. Creating the
// function/triggers (and the missing expenses.updated_at column) does not
// modify any existing row or value.
const TABLES_WITH_UPDATED_AT = [
  'users',
  'tokens',
  'skin_tests',
  'pure_exchange',
  'entries',
  'expense_master',
  'expenses',
  'cash_adjustments',
  'company_details',
];

async function up(client) {
  // expenses was created without updated_at; add it (existing rows receive
  // the column default - there is no prior value to overwrite).
  await client.query(
    'ALTER TABLE expenses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP'
  );

  await client.query(`
    CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
    BEGIN
      NEW.updated_at = CURRENT_TIMESTAMP;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);

  for (const table of TABLES_WITH_UPDATED_AT) {
    const triggerName = `trg_${table}_set_updated_at`;
    // CREATE OR REPLACE TRIGGER needs PostgreSQL 14+; a guarded DO block
    // keeps this idempotent on any supported version without DROP.
    await client.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (
           SELECT 1 FROM pg_trigger WHERE tgname = '${triggerName}' AND tgrelid = '${table}'::regclass
         ) THEN
           CREATE TRIGGER ${triggerName}
           BEFORE UPDATE ON ${table}
           FOR EACH ROW EXECUTE FUNCTION set_updated_at();
         END IF;
       END $$`
    );
  }
}

module.exports = { version: 3, name: 'updated-at-triggers', up };
