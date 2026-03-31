const fs = require("fs/promises");
const path = require("path");
const pool = require("../src/db/postgres");
const redis = require("../src/db/redis");

async function setupDatabase() {
  const schemaPath = path.join(__dirname, "../src/db/schema.sql");
  const sql = await fs.readFile(schemaPath, "utf8");
  await pool.query(sql);
}

async function cleanDatabase() {
  await pool.query("DELETE FROM payment_events");
  await pool.query("DELETE FROM payments");
  await pool.query("DELETE FROM orders");
}

async function cleanRedis() {
  const keys = await redis.keys("idem:*");
  if (keys.length > 0) {
    await redis.del(...keys);
  }
}

async function teardownAll() {
  await pool.end();
  await redis.quit();
}

/**
 * Create a test order directly in the DB. Returns the order row.
 */
async function createTestOrder(overrides = {}) {
  const {
    customerId = "test_customer",
    amount = 100.0,
    status = "PENDING",
  } = overrides;

  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, amount, status)
     VALUES ($1, $2, $3)
     RETURNING id, customer_id AS "customerId", amount, status`,
    [customerId, amount, status]
  );
  return rows[0];
}

/**
 * Count payments for a given order.
 */
async function countPaymentsForOrder(orderId) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM payments WHERE order_id = $1",
    [orderId]
  );
  return rows[0].count;
}

/**
 * Count webhook events for a given provider_event_id.
 */
async function countWebhookEvents(providerEventId) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM payment_events WHERE provider_event_id = $1",
    [providerEventId]
  );
  return rows[0].count;
}

/**
 * Get current order status by ID.
 */
async function getOrderStatus(orderId) {
  const { rows } = await pool.query(
    "SELECT status FROM orders WHERE id = $1",
    [orderId]
  );
  return rows[0]?.status || null;
}

module.exports = {
  pool,
  redis,
  setupDatabase,
  cleanDatabase,
  cleanRedis,
  teardownAll,
  createTestOrder,
  countPaymentsForOrder,
  countWebhookEvents,
  getOrderStatus,
};
