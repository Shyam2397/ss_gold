// v2 indexes: support the date-range and code lookups used by CashBook,
// Dashboard and Unpaid Customers reporting. Additive only - creating an
// index never modifies existing rows.
const INDEXES = [
  ['idx_tokens_date', 'tokens', 'date'],
  ['idx_tokens_is_paid_date', 'tokens', 'is_paid, date'],
  ['idx_tokens_code', 'tokens', 'code'],
  ['idx_skin_tests_code', 'skin_tests', 'code'],
  ['idx_expenses_date', 'expenses', 'date'],
  ['idx_expenses_expense_type', 'expenses', 'expense_type'],
  ['idx_cash_adjustments_date', 'cash_adjustments', 'date'],
];

async function up(client) {
  for (const [name, table, columns] of INDEXES) {
    await client.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${columns})`);
  }
}

module.exports = { version: 2, name: 'indexes', up };
