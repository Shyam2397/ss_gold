const { pool } = require('../config/database');

// Create a new expense type
const createExpenseType = async (req, res) => {
  const { expense_name } = req.body;

  if (!expense_name) {
    return res.status(400).json({ error: 'Expense name is required' });
  }

  try {
    const result = await pool.query(
      'INSERT INTO expense_master (expense_name) VALUES ($1) RETURNING id',
      [expense_name]
    );
    return res.status(201).json({
      id: result.rows[0].id,
      expense_name,
      message: 'Expense type created successfully'
    });
  } catch (err) {
    if (err.code === '23505') { // PostgreSQL unique violation error code
      return res.status(409).json({ error: 'Expense type already exists' });
    }
    console.error('Error creating expense type:', err);
    return res.status(500).json({ error: 'Failed to create expense type' });
  }
};

// Get all expense types
const getAllExpenseTypes = async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM expense_master ORDER BY expense_name ASC');
    return res.json(result.rows);
  } catch (err) {
    console.error('Error fetching expense types:', err);
    return res.status(500).json({ error: 'Failed to fetch expense types' });
  }
};

// Update an expense type.
// Guard: legacy expenses rows may store the type by NAME (newer rows store
// the master id, resolved by JOIN - renames do not affect those). Renaming
// while name-based expenses exist would disconnect them, so block with 409.
const updateExpenseType = async (req, res) => {
  const { id } = req.params;
  const { expense_name } = req.body;

  if (!expense_name) {
    return res.status(400).json({ error: 'Expense name is required' });
  }

  try {
    const existing = await pool.query('SELECT id, expense_name FROM expense_master WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Expense type not found' });
    }
    const currentName = existing.rows[0].expense_name;

    if (expense_name !== currentName) {
      const usage = await pool.query(
        'SELECT count(*)::int AS n FROM expenses WHERE expense_type = $1',
        [currentName]
      );
      if (usage.rows[0].n > 0) {
        return res.status(409).json({
          error: `Expense type '${currentName}' is used by ${usage.rows[0].n} expense(s) recorded under this name. Renaming it would disconnect those records.`
        });
      }
    }

    const result = await pool.query(
      `UPDATE expense_master
       SET expense_name = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING *`,
      [expense_name, id]
    );

    return res.json({
      ...result.rows[0],
      message: 'Expense type updated successfully'
    });
  } catch (err) {
    if (err.code === '23505') { // PostgreSQL unique violation error code
      return res.status(409).json({ error: 'Expense type already exists' });
    }
    console.error('Error updating expense type:', err);
    return res.status(500).json({ error: 'Failed to update expense type' });
  }
};

// Delete an expense type.
// Guard: refuse while any expense still references this type, whether by
// master id (newer rows store expense_type as the id string) or by name
// (legacy rows).
const deleteExpenseType = async (req, res) => {
  const { id } = req.params;

  try {
    const existing = await pool.query('SELECT id, expense_name FROM expense_master WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Expense type not found' });
    }

    const usage = await pool.query(
      'SELECT count(*)::int AS n FROM expenses WHERE expense_type = $1 OR expense_type = $2',
      [String(existing.rows[0].id), existing.rows[0].expense_name]
    );
    if (usage.rows[0].n > 0) {
      return res.status(409).json({
        error: `Expense type is used by ${usage.rows[0].n} expense(s). Delete or reassign those expenses first.`
      });
    }

    await pool.query('DELETE FROM expense_master WHERE id = $1', [id]);
    return res.json({ message: 'Expense type deleted successfully' });
  } catch (err) {
    console.error('Error deleting expense type:', err);
    return res.status(500).json({ error: 'Failed to delete expense type' });
  }
};

module.exports = {
  createExpenseType,
  getAllExpenseTypes,
  updateExpenseType,
  deleteExpenseType
};
