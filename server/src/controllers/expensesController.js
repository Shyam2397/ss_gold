const { pool } = require('../config/database');
const { checkDateParam } = require('../utils/dates');

// Expense references: the UI dropdown stores expense_master.id (as a
// numeric string); legacy rows may hold the type name as free text.
// Numeric values must reference an existing master row; non-numeric
// legacy text remains valid for backward compatibility.
const expenseTypeReferenceProblem = async (expenseType) => {
  if (expenseType === undefined || expenseType === null || String(expenseType).trim() === '') {
    return 'Expense type is required';
  }
  const typeValue = String(expenseType).trim();
  if (/^\d+$/.test(typeValue)) {
    const found = await pool.query('SELECT id FROM expense_master WHERE id = $1', [typeValue]);
    if (found.rows.length === 0) {
      return `Invalid expense type: no expense type with id ${typeValue} exists`;
    }
  }
  return null;
};

// Create a new expense
const createExpense = async (req, res) => {
  const { date, expense_type, amount, paid_to, pay_mode, remarks } = req.body;

  const dateError = checkDateParam(date);
  if (dateError) {
    return res.status(400).json({ error: dateError });
  }

  const referenceProblem = await expenseTypeReferenceProblem(expense_type).catch((err) => {
    console.error('Error validating expense type:', err);
    return 'Failed to validate expense type';
  });
  if (referenceProblem) {
    return res.status(400).json({ error: referenceProblem });
  }

  const sql = `
    INSERT INTO expenses (date, expense_type, amount, paid_to, pay_mode, remarks)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *
  `;

  try {
    const result = await pool.query(sql, [date, expense_type, amount, paid_to, pay_mode, remarks]);
    res.status(201).json({ id: result.rows[0].id, data: result.rows[0] });
  } catch (err) {
    console.error('Error creating expense:', err);
    return res.status(500).json({ error: 'Failed to create expense' });
  }
};

// Get all expenses
const getAllExpenses = async (req, res) => {
  const { from_date, to_date } = req.query;

  let sql = `
    SELECT 
      e.id, 
      TO_CHAR(e.date, 'YYYY-MM-DD') as date, 
      e.expense_type, 
      em.expense_name, 
      e.amount, 
      e.paid_to, 
      e.pay_mode, 
      e.remarks, 
      e.created_at
    FROM expenses e
    LEFT JOIN expense_master em ON CASE WHEN e.expense_type ~ '^[0-9]+$' THEN e.expense_type::integer ELSE NULL END = em.id
  `;

  const params = [];
  let paramIndex = 1;

  if (from_date && to_date) {
    sql += ` WHERE e.date BETWEEN $${paramIndex++} AND $${paramIndex++}`;
    params.push(from_date, to_date);
  } else if (from_date) {
    sql += ` WHERE e.date >= $${paramIndex++}`;
    params.push(from_date);
  } else if (to_date) {
    sql += ` WHERE e.date <= $${paramIndex++}`;
    params.push(to_date);
  }

  sql += ' ORDER BY e.date DESC';

  try {
    const result = await pool.query(sql, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching expenses:', err);
    return res.status(500).json({ error: 'Failed to fetch expenses' });
  }
};

// Get expense by ID
const getExpenseById = async (req, res) => {
  const { id } = req.params;
  
  const sql = `
    SELECT id, date, expense_type, amount, paid_to, pay_mode, remarks, created_at
    FROM expenses
    WHERE id = $1
  `;

  try {
    const result = await pool.query(sql, [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error fetching expense:', err);
    return res.status(500).json({ error: 'Failed to fetch expense' });
  }
};

// Update an expense
const updateExpense = async (req, res) => {
  const { id } = req.params;
  const { date, expense_type, amount, paid_to, pay_mode, remarks } = req.body;

  const dateError = checkDateParam(date);
  if (dateError) {
    return res.status(400).json({ error: dateError });
  }

  const referenceProblem = await expenseTypeReferenceProblem(expense_type).catch((err) => {
    console.error('Error validating expense type:', err);
    return 'Failed to validate expense type';
  });
  if (referenceProblem) {
    return res.status(400).json({ error: referenceProblem });
  }

  const sql = `
    UPDATE expenses 
    SET date = $1, 
        expense_type = $2, 
        amount = $3, 
        paid_to = $4, 
        pay_mode = $5, 
        remarks = $6
    WHERE id = $7
    RETURNING *
  `;

  try {
    const result = await pool.query(sql, [
      date, 
      expense_type, 
      amount, 
      paid_to, 
      pay_mode, 
      remarks, 
      id
    ]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    res.json({ message: 'Expense updated successfully', data: result.rows[0] });
  } catch (err) {
    console.error('Error updating expense:', err);
    return res.status(500).json({ error: 'Failed to update expense' });
  }
};

// Delete an expense
const deleteExpense = async (req, res) => {
  const { id } = req.params;

  const sql = `
    DELETE FROM expenses 
    WHERE id = $1
    RETURNING *
  `;

  try {
    const result = await pool.query(sql, [id]);
    
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    res.json({ message: 'Expense deleted successfully', data: result.rows[0] });
  } catch (err) {
    console.error('Error deleting expense:', err);
    return res.status(500).json({ error: 'Failed to delete expense' });
  }
};

module.exports = {
  createExpense,
  getAllExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense
};
