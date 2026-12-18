const { pool } = require('../config/database');
const { handleDatabaseError } = require('../middleware/errorHandler');
const { checkDateParam, checkTimeParam } = require('../utils/dates');

// The tokens table is created centrally by createTokensTable() in
// models/tables.js via initializeTables() - no table creation at module load.

const getAllTokens = async (req, res) => {
  const { from_date, to_date } = req.query;
  const client = await pool.connect();
  
  try {
    let query = `
      SELECT 
        id,
        token_no,
        TO_CHAR(date, 'YYYY-MM-DD') as date,
        time,
        code,
        name,
        test,
        weight,
        sample,
        amount,
        is_paid
      FROM tokens
    `;

    const params = [];
    let paramIndex = 1;
    const conditions = [];

    if (from_date) {
      conditions.push(`date >= $${paramIndex++}`);
      params.push(from_date);
    }
    if (to_date) {
      conditions.push(`date <= $${paramIndex++}`);
      params.push(to_date);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' ORDER BY id DESC';

    const result = await client.query(query, params);

    const transformedRows = result.rows.map(row => ({
      id: row.id,
      tokenNo: row.token_no,
      date: row.date,
      time: row.time,
      code: row.code,
      name: row.name,
      test: row.test,
      weight: row.weight,
      sample: row.sample,
      amount: row.amount,
      isPaid: row.is_paid
    }));

    res.json(transformedRows);
  } catch (err) {
    console.error('Error in getAllTokens:', err);
    return handleDatabaseError(err, res);
  } finally {
    client.release();
  }
};

const getTokenByNumber = async (req, res) => {
  try {
    // Use TO_CHAR to explicitly format the date
    const result = await pool.query(
      `SELECT 
        id, 
        token_no,
        TO_CHAR(date, 'YYYY-MM-DD') as date,
        time,
        code,
        name,
        test,
        weight,
        sample,
        amount,
        is_paid
      FROM tokens 
      WHERE token_no = $1`,
      [req.params.tokenNo]
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ 
        success: false, 
        message: 'Token not found' 
      });
    }

    // Transform to camelCase for frontend
    const row = result.rows[0];
    const transformedRow = {
      id: row.id,
      tokenNo: row.token_no,
      date: row.date,  // This is now already formatted as YYYY-MM-DD
      time: row.time,
      code: row.code,
      name: row.name,
      test: row.test,
      weight: row.weight,
      sample: row.sample,
      amount: row.amount,
      isPaid: row.is_paid
    };

    res.json({ 
      success: true,
      data: transformedRow 
    });
  } catch (err) {
    console.error('Database error:', err);
    handleDatabaseError(err, res);
  }
};

const TOKEN_LIMIT_MESSAGE = 'Token number limit reached. Please contact administrator.';

const parseWellFormedToken = (tokenNo) => {
  const match = /^([A-Z])(\d+)$/.exec(String(tokenNo ?? ''));
  return match ? { letter: match[1], number: parseInt(match[2], 10) } : null;
};

// Counter position = last automatically-consumed number. Next preview is
// the following well-formed number (A999 -> B1), or null at Z999.
const nextFromCounter = ({ letter, number }) => {
  if (letter === 'Z' && number >= 999) return null;
  if (number >= 999) return { letter: String.fromCharCode(letter.charCodeAt(0) + 1), number: 1 };
  return { letter, number: number + 1 };
};

const comparePosition = (a, b) =>
  a.letter !== b.letter ? (a.letter > b.letter ? 1 : -1) : Math.sign(a.number - b.number);

const createToken = async (req, res) => {
  const { tokenNo, date, time, code, name, test, weight, sample, amount } = req.body;
  // DATE/TIME columns must receive ISO values - a display-formatted
  // 'DD-MM-YYYY' is parsed per session DateStyle and can fail or shift a day.
  const dateError = checkDateParam(date) || checkTimeParam(time);
  if (dateError) {
    return res.status(400).json({ error: dateError });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock the counter row first: concurrent creates serialise here, so
    // the allocation decision and the insert below are atomic together.
    const counterRes = await client.query(
      'SELECT letter, token_number FROM token_counter WHERE id = 1 FOR UPDATE'
    );
    if (counterRes.rows.length === 0) {
      const err = new Error('token_counter row missing - migrations have not been applied');
      err.code = 'TOKEN_COUNTER_MISSING';
      throw err;
    }
    const counter = {
      letter: counterRes.rows[0].letter,
      number: Number(counterRes.rows[0].token_number),
    };

    let finalTokenNo = tokenNo;
    let counterAdvance = null;
    const parsed = tokenNo ? parseWellFormedToken(tokenNo) : null;
    if (!tokenNo) {
      const next = nextFromCounter(counter);
      if (!next) {
        const err = new Error(TOKEN_LIMIT_MESSAGE);
        err.code = 'TOKEN_NUMBER_LIMIT';
        throw err;
      }
      finalTokenNo = `${next.letter}${next.number}`;
      counterAdvance = next;
    } else if (parsed) {
      // Well-formed manual/previewed number: consume it if it is the next
      // automatic number, or advance the counter past it if it is ahead.
      // Numbers at/behind the counter (incl. deliberately re-entered
      // historical numbers) insert as-is - the UNIQUE constraint decides.
      const next = nextFromCounter(counter);
      const isNext = next && parsed.letter === next.letter && parsed.number === next.number;
      if (isNext || comparePosition(parsed, counter) > 0) counterAdvance = parsed;
    }
    // Custom-format manual numbers never touch the counter.

    if (counterAdvance) {
      await client.query('UPDATE token_counter SET letter = $1, token_number = $2 WHERE id = 1', [
        counterAdvance.letter,
        counterAdvance.number,
      ]);
    }

    const result = await client.query(
      `INSERT INTO tokens (token_no, date, time, code, name, test, weight, sample, amount, is_paid) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0) 
       RETURNING id, token_no, TO_CHAR(date, 'YYYY-MM-DD') as date, time, code, name, test, weight, sample, amount, is_paid`,
      [finalTokenNo, date, time, code, name, test, weight, sample, amount]
    );
    await client.query('COMMIT');
    // Transform to camelCase for frontend
    const transformedRow = {
      id: result.rows[0].id,
      tokenNo: result.rows[0].token_no,
      date: result.rows[0].date,
      time: result.rows[0].time,
      code: result.rows[0].code,
      name: result.rows[0].name,
      test: result.rows[0].test,
      weight: result.rows[0].weight,
      sample: result.rows[0].sample,
      amount: result.rows[0].amount,
      isPaid: result.rows[0].is_paid
    };
    res.status(201).json(transformedRow);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === 'TOKEN_NUMBER_LIMIT') {
      return res.status(400).json({ error: TOKEN_LIMIT_MESSAGE });
    }
    if (err.code === 'TOKEN_COUNTER_MISSING') {
      console.error('Error creating token:', err.message);
      return res.status(500).json({ error: 'Token numbering is not initialized. Please contact administrator.' });
    }
    console.error('Error creating token:', err);
    return handleDatabaseError(err, res);
  } finally {
    client.release();
  }
};

const updateToken = async (req, res) => {
  const { tokenNo, date, time, code, name, test, weight, sample, amount } = req.body;
  const dateError = checkDateParam(date) || checkTimeParam(time);
  if (dateError) {
    return res.status(400).json({ error: dateError });
  }
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');

    // Check if the token number exists for any other record
    const duplicateCheck = await client.query(
      'SELECT id FROM tokens WHERE token_no = $1 AND id != $2',
      [tokenNo, req.params.id]
    );

    if (duplicateCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ 
        success: false,
        error: "Token number already exists" 
      });
    }

    const result = await client.query(
      `UPDATE tokens 
       SET token_no = $1, date = $2, time = $3, code = $4, name = $5, 
           test = $6, weight = $7, sample = $8, amount = $9 
       WHERE id = $10 
       RETURNING id, token_no, TO_CHAR(date, 'YYYY-MM-DD') as date, time, code, name, test, weight, sample, amount, is_paid`,
      [tokenNo, date, time, code, name, test, weight, sample, amount, req.params.id]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ 
        success: false,
        error: "Token not found" 
      });
    }

    await client.query('COMMIT');

    // Transform to camelCase for frontend.
    // Returned flat to match createToken, so the client has one shape to merge
    // for both operations. This endpoint has a single caller, so nothing else
    // depends on the previous { success, data } envelope.
    const transformedRow = {
      id: result.rows[0].id,
      tokenNo: result.rows[0].token_no,
      date: result.rows[0].date,
      time: result.rows[0].time,
      code: result.rows[0].code,
      name: result.rows[0].name,
      test: result.rows[0].test,
      weight: result.rows[0].weight,
      sample: result.rows[0].sample,
      amount: result.rows[0].amount,
      isPaid: result.rows[0].is_paid
    };

    res.status(200).json(transformedRow);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error updating token:', err);
    return handleDatabaseError(err, res);
  } finally {
    client.release();
  }
};

const updatePaymentStatus = async (req, res) => {
  const { isPaid } = req.body;
  try {
    const result = await pool.query(
      "UPDATE tokens SET is_paid = $1 WHERE id = $2 RETURNING *",
      [isPaid ? 1 : 0, req.params.id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Token not found" });
    }
    // Transform to camelCase for frontend
    const transformedRow = {
      id: result.rows[0].id,
      tokenNo: result.rows[0].token_no,
      date: result.rows[0].date,
      time: result.rows[0].time,
      code: result.rows[0].code,
      name: result.rows[0].name,
      test: result.rows[0].test,
      weight: result.rows[0].weight,
      sample: result.rows[0].sample,
      amount: result.rows[0].amount,
      isPaid: result.rows[0].is_paid
    };
    res.status(200).json({ updatedID: result.rowCount, token: transformedRow });
  } catch (err) {
    return handleDatabaseError(err, res);
  }
};

const deleteToken = async (req, res) => {
  try {
    const result = await pool.query(
      "DELETE FROM tokens WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Token not found" });
    }
    // Transform to camelCase for frontend
    const transformedRow = {
      id: result.rows[0].id,
      tokenNo: result.rows[0].token_no,
      date: result.rows[0].date,
      time: result.rows[0].time,
      code: result.rows[0].code,
      name: result.rows[0].name,
      test: result.rows[0].test,
      weight: result.rows[0].weight,
      sample: result.rows[0].sample,
      amount: result.rows[0].amount,
      isPaid: result.rows[0].is_paid
    };
    res.status(200).json({ deletedID: result.rowCount, token: transformedRow });
  } catch (err) {
    return handleDatabaseError(err, res);
  }
};

const generateTokenNumber = async (req, res) => {
  // Preview only (unchanged UI workflow): shows the next automatic number
  // without consuming it. Consumption happens atomically in createToken.
  let client;
  try {
    client = await pool.connect();
    const result = await client.query('SELECT letter, token_number FROM token_counter WHERE id = 1');
    if (result.rows.length === 0) {
      return res.status(500).json({ error: 'Token numbering is not initialized. Please contact administrator.' });
    }
    const next = nextFromCounter({
      letter: result.rows[0].letter,
      number: Number(result.rows[0].token_number),
    });
    if (!next) {
      return res.status(400).json({ error: TOKEN_LIMIT_MESSAGE });
    }
    return res.json({ tokenNo: `${next.letter}${next.number}` });
  } catch (err) {
    console.error('Token generation error:', err);
    return handleDatabaseError(err, res);
  } finally {
    if (client) client.release();
  }
};

module.exports = {
  getAllTokens,
  getTokenByNumber,
  createToken,
  updateToken,
  updatePaymentStatus,
  deleteToken,
  generateTokenNumber
};
