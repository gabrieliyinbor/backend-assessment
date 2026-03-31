const pool = require("../db/postgres");

async function createOrder({ customerId, amount }) {
  const query = `
    INSERT INTO orders (customer_id, amount, status)
    VALUES ($1, $2, 'PENDING')
    RETURNING id, customer_id AS "customerId", amount, status, created_at AS "createdAt"
  `;
  const { rows } = await pool.query(query, [customerId, amount]);
  return rows[0];
}

async function getOrderById(orderId) {
  const query = `
    SELECT id, customer_id AS "customerId", amount, status, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM orders
    WHERE id = $1
  `;
  const { rows } = await pool.query(query, [orderId]);
  return rows[0] || null;
}

/**
 * Lock the order row using SELECT ... FOR UPDATE within a transaction.
 * Must be called inside an active transaction (pass the client).
 */
async function getOrderByIdForUpdate(client, orderId) {
  const query = `
    SELECT id, customer_id AS "customerId", amount, status, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM orders
    WHERE id = $1
    FOR UPDATE
  `;
  const { rows } = await client.query(query, [orderId]);
  return rows[0] || null;
}

/**
 * Mark an order as PAID only if it is currently PENDING.
 * Returns the updated row or null if the transition was invalid.
 */
async function markOrderAsPaid(orderId, client = null) {
  const query = `
    UPDATE orders
    SET status = 'PAID', updated_at = NOW()
    WHERE id = $1 AND status = 'PENDING'
    RETURNING id, customer_id AS "customerId", amount, status, created_at AS "createdAt", updated_at AS "updatedAt"
  `;
  const executor = client || pool;
  const { rows } = await executor.query(query, [orderId]);
  return rows[0] || null;
}

/**
 * Mark an order as FAILED only if it is currently PENDING.
 */
async function markOrderAsFailed(orderId, client = null) {
  const query = `
    UPDATE orders
    SET status = 'FAILED', updated_at = NOW()
    WHERE id = $1 AND status = 'PENDING'
    RETURNING id, customer_id AS "customerId", amount, status, created_at AS "createdAt", updated_at AS "updatedAt"
  `;
  const executor = client || pool;
  const { rows } = await executor.query(query, [orderId]);
  return rows[0] || null;
}

async function getOrderWithPayments(orderId) {
  const orderQuery = `
    SELECT id, customer_id AS "customerId", amount, status, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM orders
    WHERE id = $1
  `;
  const paymentsQuery = `
    SELECT id, order_id AS "orderId", amount, provider_txn_id AS "providerTxnId", status, created_at AS "createdAt"
    FROM payments
    WHERE order_id = $1
    ORDER BY created_at ASC
  `;

  const [orderResult, paymentResult] = await Promise.all([
    pool.query(orderQuery, [orderId]),
    pool.query(paymentsQuery, [orderId]),
  ]);

  if (orderResult.rowCount === 0) {
    return null;
  }

  return {
    ...orderResult.rows[0],
    payments: paymentResult.rows,
  };
}

module.exports = {
  createOrder,
  getOrderById,
  getOrderByIdForUpdate,
  markOrderAsPaid,
  markOrderAsFailed,
  getOrderWithPayments,
};
