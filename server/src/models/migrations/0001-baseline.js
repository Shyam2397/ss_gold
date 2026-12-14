const {
  createUsersTable,
  createTokensTable,
  createSkinTestsTable,
  createExpenseMasterTable,
  createExpensesTable,
  createPureExchangeTable,
  createEntriesTable,
  createCashAdjustmentsTable,
  createCompanyDetailsTable,
} = require('../tables');

// v1 baseline: create every table in dependency order (tokens before the
// tables that reference it), then converge pre-existing tables to the
// canonical shape. Every statement is additive or widening only - existing
// rows and token numbers are never rewritten or removed. Runs inside the
// migration runner's transaction.
async function up(client) {
  await createUsersTable(client);
  await createTokensTable(client);
  await createSkinTestsTable(client);
  await createExpenseMasterTable(client);
  await createExpensesTable(client);
  await createPureExchangeTable(client);
  await createEntriesTable(client);
  await createCashAdjustmentsTable(client);
  await createCompanyDetailsTable(client);

  // Convergence for tables created by earlier definitions. On a fresh
  // database every check below is already satisfied and is a no-op.
  const cols = await client.query(
    `SELECT table_name, column_name, character_maximum_length, numeric_precision, numeric_scale
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name IN ('tokens', 'skin_tests', 'pure_exchange')`
  );
  const find = (table, column) => cols.rows.find((r) => r.table_name === table && r.column_name === column);

  for (const table of ['tokens', 'skin_tests', 'pure_exchange']) {
    const tokenCol = find(table, 'token_no');
    if (tokenCol && tokenCol.character_maximum_length !== null && tokenCol.character_maximum_length < 50) {
      await client.query(`ALTER TABLE ${table} ALTER COLUMN token_no TYPE VARCHAR(50)`);
    }
  }

  const weightCol = find('tokens', 'weight');
  if (weightCol && (weightCol.numeric_precision < 10 || weightCol.numeric_scale < 3)) {
    await client.query('ALTER TABLE tokens ALTER COLUMN weight TYPE DECIMAL(10,3)');
  }

  if (!find('tokens', 'created_at')) {
    await client.query('ALTER TABLE tokens ADD COLUMN created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP');
  }
  if (!find('tokens', 'updated_at')) {
    await client.query('ALTER TABLE tokens ADD COLUMN updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP');
  }
}

module.exports = { version: 1, name: 'baseline', up };
