// Users: registration and login. Issues the JWT that the gateway checks.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import express from 'express';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { log, mustEnv, observe, register, sleep } from './common.js';

const PORT = process.env.PORT || 8001;
const JWT_SECRET = mustEnv('JWT_SECRET');
const pool = new pg.Pool({ connectionString: mustEnv('DATABASE_URL'), connectionTimeoutMillis: 2000 });
pool.on('error', (err) => log('error', 'database connection lost', { error: err.message }));

const scrypt = promisify(scryptCb);

async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}

async function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(hash, await scrypt(password, salt, 64));
}

const session = (user) => ({
  token: jwt.sign({}, JWT_SECRET, { subject: String(user.id), expiresIn: '24h' }),
  user: { id: user.id, name: user.name, email: user.email },
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');

const app = express();
app.disable('x-powered-by');
app.use(observe);
app.use(express.json({ limit: '20kb' }));

app.get('/healthz', (_req, res) => res.send('ok'));
app.get('/readyz', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.send('ok');
  } catch {
    res.status(503).send('not ready');
  }
});
app.get('/metrics', async (_req, res) => {
  res.type(register.contentType).send(await register.metrics());
});

app.post('/users/register', async (req, res) => {
  const name = text(req.body?.name);
  const email = text(req.body?.email).toLowerCase();
  const password = req.body?.password;
  if (!name || name.length > 100 || email.length > 200 || !/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ error: 'a name and a valid email are required' });
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: 'password must be 8 to 200 characters' });
  }
  const { rows } = await pool.query(
    `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING RETURNING id, name, email`,
    [name, email, await hashPassword(password)],
  );
  if (!rows.length) return res.status(409).json({ error: 'email is already registered' });
  res.status(201).json(session(rows[0]));
});

app.post('/users/login', async (req, res) => {
  const email = text(req.body?.email).toLowerCase();
  const password = req.body?.password;
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  if (!rows.length || typeof password !== 'string' || !(await checkPassword(password, rows[0].password_hash))) {
    return res.status(401).json({ error: 'wrong email or password' });
  }
  res.json(session(rows[0]));
});

app.use((err, _req, res, _next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) log('error', 'request failed', { error: err.message });
  res.status(status).json({ error: status === 500 ? 'internal error' : 'invalid request' });
});

let server;
function shutdown() {
  log('info', 'shutting down');
  if (!server) process.exit(0);
  server.close(() => pool.end().then(() => process.exit(0)));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Wait for the database. The lock stops two replicas that start together
// from creating the same table at once.
for (;;) {
  try {
    await pool.query(`
      BEGIN;
      SELECT pg_advisory_xact_lock(1);
      CREATE TABLE IF NOT EXISTS users (
        id            SERIAL PRIMARY KEY,
        name          TEXT NOT NULL,
        email         TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      COMMIT;`);
    break;
  } catch (err) {
    log('warn', 'waiting for database', { error: err.message });
    await sleep(2000);
  }
}
server = app.listen(PORT, () => log('info', 'listening', { port: Number(PORT) }));
