const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { runMigrations } = require('./models/migrations');
const { pool } = require('./config/database');

// Import routes
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const entriesRoutes = require('./routes/entriesRoutes');
const tokensRoutes = require('./routes/tokensRoutes');
const skinTestsRoutes = require('./routes/skinTestsRoutes');
const expenseMasterRoutes = require('./routes/expenseMaster');
const expensesRoutes = require('./routes/expensesRoutes');
const pureExchangeRoutes = require('./routes/pureExchangeRoutes');
const cashAdjustmentRoutes = require('./routes/cashAdjustmentRoutes');
const cashbookRoutes = require('./routes/cashbookRoutes');
const companyDetailsRoutes = require('./routes/companyDetailsRoutes');

const app = express();
const port = parseInt(process.env.PORT, 10) || 3001;

// The API only serves the local desktop app. Requests from the packaged
// renderer arrive with a file:// (null) origin, and development runs from a
// localhost Vite origin; anything else is rejected.
const LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const isAllowedOrigin = (origin) => !origin || origin === 'null' || LOCAL_ORIGIN_PATTERN.test(origin);

app.use(cors({
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  }
}));
app.use(bodyParser.json());

// Health check endpoint
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT NOW()');
    res.json({ 
      status: 'healthy',
      database: 'connected',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(503).json({ 
      status: 'unhealthy',
      database: 'disconnected',
      error: process.env.NODE_ENV === 'development' ? err.message : 'Database connection error'
    });
  }
});

// Graceful shutdown requested by the Electron main process (packaged mode).
// Requires the per-boot token injected via SSG_SHUTDOWN_TOKEN; triggers the
// same SIGTERM path as a signal (server.close + pool.end in server.js).
app.post('/shutdown', (req, res) => {
  const expected = process.env.SSG_SHUTDOWN_TOKEN;
  if (!expected || req.get('x-ssg-shutdown-token') !== expected) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  res.json({ success: true });
  setImmediate(() => process.emit('SIGTERM'));
});

// Initialize database and start server
const startServer = async () => {
  try {
    console.log(`[Server] Starting with PORT=${port}, NODE_ENV=${process.env.NODE_ENV || 'unset'}`);
    // Test database connection
    await pool.query('SELECT NOW()');

    // Initialize/upgrade database schema (versioned migrations; backs up
    // and verifies existing databases first - failures abort startup)
    await runMigrations();

    // Routes
    app.use('/auth', authRoutes);
    app.use('/users', userRoutes);
    app.use('/entries', entriesRoutes);
    app.use('/tokens', tokensRoutes);
    app.use('/skin-tests', skinTestsRoutes);
    app.use('/api/expense-master', expenseMasterRoutes);
    app.use('/api/expenses', expensesRoutes);
    app.use('/pure-exchange', pureExchangeRoutes);
    app.use('/api/cash-adjustments', cashAdjustmentRoutes);
    app.use('/api/cashbook', cashbookRoutes);
    app.use('/api/company-details', companyDetailsRoutes);

    // Error handling must come after the routes so it can actually catch them.
    app.use((err, req, res, next) => {
      console.error('Unhandled error:', err);
      res.status(500).json({
        error: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error'
      });
    });

    // Bind to loopback only so the local API is never exposed to the LAN.
    const server = app.listen(port, '127.0.0.1', () => {
      console.log(`[Server] Listening on port ${port}`);
      if (process.env.NODE_ENV === 'development') {
        console.log(`Development mode: Detailed error messages enabled`);
      }
    });

    return server;
  } catch (error) {
    console.error('Error starting server:', error);
    throw error;
  }
};

// Start the server
if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer };
