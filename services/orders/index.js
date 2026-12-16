// Orders: food orders. Asks the restaurants service for current prices, saves
// the order, then announces it on RabbitMQ so tracking and notifications react.
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import express from 'express';
import pg from 'pg';
import { log, mustEnv, observe, register, sleep } from './common.js';

const PORT = process.env.PORT || 8003;
const RABBITMQ_URL = mustEnv('RABBITMQ_URL');
const RESTAURANTS_URL = mustEnv('RESTAURANTS_URL');
const pool = new pg.Pool({ connectionString: mustEnv('DATABASE_URL'), connectionTimeoutMillis: 2000 });
pool.on('error', (err) => log('error', 'database connection lost', { error: err.message }));

let server;
let channel = null;
let stopping = false;

async function connectBroker() {
  while (!stopping) {
    try {
      const conn = await amqp.connect(RABBITMQ_URL);
      conn.on('error', (err) => log('error', 'broker error', { error: err.message }));
      const ch = await conn.createConfirmChannel();
      ch.on('error', (err) => log('error', 'broker channel error', { error: err.message }));
      await ch.assertExchange('events', 'topic', { durable: true });
      conn.on('close', () => {
        channel = null;
        connectBroker();
      });
      channel = ch;
      log('info', 'connected to broker');
      return;
    } catch (err) {
      log('warn', 'broker unavailable, retrying', { error: err.message });
      await sleep(2000);
    }
  }
}

// Resolves once RabbitMQ confirms it has the message.
function publish(event) {
  return new Promise((resolve, reject) => {
    if (!channel) return reject(new Error('broker not connected'));
    const timer = setTimeout(() => reject(new Error('broker timed out')), 5000);
    channel.publish('events', event.type, Buffer.from(JSON.stringify(event)),
      { persistent: true, contentType: 'application/json' },
      (err) => {
        clearTimeout(timer);
        err ? reject(err) : resolve();
      });
  });
}

const app = express();
app.disable('x-powered-by');
app.use(observe);
app.use(express.json({ limit: '20kb' }));

app.get('/healthz', (_req, res) => res.send('ok'));
app.get('/readyz', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    if (!channel) throw new Error('broker not connected');
    res.send('ok');
  } catch {
    res.status(503).send('not ready');
  }
});
app.get('/metrics', async (_req, res) => {
  res.type(register.contentType).send(await register.metrics());
});

// The gateway sets X-User-Id after checking the login token.
app.use('/orders', (req, res, next) => {
  req.userId = Number(req.get('X-User-Id'));
  if (!Number.isInteger(req.userId) || req.userId < 1) return res.status(401).json({ error: 'login required' });
  next();
});

const COLUMNS = `id, restaurant, items, address, total::float AS total, created_at AS "createdAt"`;

app.get('/orders', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM orders WHERE user_id = $1 ORDER BY id DESC LIMIT 50`, [req.userId]);
  res.json(rows);
});

app.post('/orders', async (req, res) => {
  const { restaurantId, items } = req.body ?? {};
  const address = typeof req.body?.address === 'string' ? req.body.address.trim() : '';
  const validItems = Array.isArray(items) && items.length > 0 && items.length <= 50 &&
    items.every((i) => Number.isInteger(i?.itemId) && Number.isInteger(i?.quantity) && i.quantity >= 1 && i.quantity <= 20);
  if (!Number.isInteger(restaurantId) || !validItems || !address || address.length > 300) {
    return res.status(400).json({ error: 'restaurantId, items (quantity 1-20) and address are required' });
  }

  // Prices always come from the restaurants service, never from the client.
  let restaurant;
  try {
    const reply = await fetch(`${RESTAURANTS_URL}/restaurants/${restaurantId}`, { signal: AbortSignal.timeout(3000) });
    if (reply.status === 404) return res.status(400).json({ error: 'unknown restaurant' });
    if (!reply.ok) throw new Error(`status ${reply.status}`);
    restaurant = await reply.json();
  } catch (err) {
    log('error', 'restaurants service failed', { error: err.message });
    return res.status(503).json({ error: 'restaurants service is unavailable' });
  }
  const menu = new Map(restaurant.menu.map((m) => [m.id, m]));
  if (!items.every((i) => menu.has(i.itemId))) return res.status(400).json({ error: 'unknown menu item' });
  const lines = items.map(({ itemId, quantity }) => {
    const { name, price } = menu.get(itemId);
    return { itemId, name, price, quantity };
  });
  const cents = lines.reduce((sum, l) => sum + Math.round(l.price * 100) * l.quantity, 0);

  // Commit only after the event is published, so no order is left without a delivery.
  const db = await pool.connect();
  let broken;
  try {
    await db.query('BEGIN');
    const { rows } = await db.query(
      `INSERT INTO orders (user_id, restaurant, items, address, total) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
      [req.userId, restaurant.name, JSON.stringify(lines), address, (cents / 100).toFixed(2)]);
    await publish({ id: randomUUID(), type: 'order.placed', kind: 'food', refId: rows[0].id, userId: req.userId });
    await db.query('COMMIT');
    res.status(201).json(rows[0]);
  } catch (err) {
    await db.query('ROLLBACK').catch((e) => { broken = e; });
    log('error', 'could not place order', { error: err.message });
    res.status(503).json({ error: 'could not place the order, please try again' });
  } finally {
    db.release(broken);
  }
});

app.use((err, _req, res, _next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) log('error', 'request failed', { error: err.message });
  res.status(status).json({ error: status === 500 ? 'internal error' : 'invalid request' });
});

function shutdown() {
  log('info', 'shutting down');
  stopping = true;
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
      CREATE TABLE IF NOT EXISTS orders (
        id         SERIAL PRIMARY KEY,
        user_id    INT NOT NULL,
        restaurant TEXT NOT NULL,
        items      JSONB NOT NULL,
        address    TEXT NOT NULL,
        total      NUMERIC(10,2) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      COMMIT;`);
    break;
  } catch (err) {
    log('warn', 'waiting for database', { error: err.message });
    await sleep(2000);
  }
}
connectBroker();
server = app.listen(PORT, () => log('info', 'listening', { port: Number(PORT) }));
