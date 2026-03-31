const ordersRepository = require("../repositories/ordersRepository");
const paymentsRepository = require("../repositories/paymentsRepository");
const paymentGateway = require("./paymentGateway");
const redis = require("../db/redis");
const pool = require("../db/postgres");

async function createOrder({ customerId, amount }) {
  if (!customerId || !amount || Number(amount) <= 0) {
    const error = new Error("customerId and positive amount are required");
    error.status = 400;
    throw error;
  }

  return ordersRepository.createOrder({
    customerId,
    amount: Number(amount),
  });
}

/**
 * Charge an order with full concurrency safety:
 * 1. Atomic idempotency check via Redis SETNX
 * 2. SELECT ... FOR UPDATE to lock the order row inside a transaction
 * 3. Payment record + order status update in the same DB transaction
 */
async function chargeOrder({ orderId, idempotencyKey }) {
  // --- Step 1: Atomic idempotency check ---
  if (idempotencyKey) {
    const existing = await redis.get(`idem:${idempotencyKey}`);
    if (existing) {
      return JSON.parse(existing);
    }
    // Attempt to claim the key atomically (NX = set-if-not-exists)
    const claimed = await redis.set(`idem:${idempotencyKey}`, "processing", "EX", 3600, "NX");
    if (!claimed) {
      // Another request claimed it between our GET and SET — spin-wait or return conflict
      const error = new Error("Duplicate request is being processed");
      error.status = 409;
      throw error;
    }
  }

  let result;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // --- Step 2: Lock the order row ---
    const order = await ordersRepository.getOrderByIdForUpdate(client, orderId);
    if (!order) {
      const error = new Error("Order not found");
      error.status = 404;
      throw error;
    }

    if (order.status !== "PENDING") {
      const error = new Error("Only pending orders can be charged");
      error.status = 409;
      throw error;
    }

    // --- Step 3: Call external payment gateway ---
    const gatewayResponse = await paymentGateway.charge({
      orderId: order.id,
      amount: order.amount,
    });

    // --- Step 4: Record payment + update order atomically ---
    const payment = await paymentsRepository.createPayment(
      {
        orderId: order.id,
        amount: gatewayResponse.chargedAmount,
        providerTxnId: gatewayResponse.providerTxnId,
        status: "SUCCESS",
      },
      client
    );

    const updatedOrder = await ordersRepository.markOrderAsPaid(order.id, client);
    if (!updatedOrder) {
      // Should not happen because we hold FOR UPDATE lock, but guard anyway
      throw new Error("Failed to update order status — unexpected state transition");
    }

    await client.query("COMMIT");

    result = { order: updatedOrder, payment };
  } catch (err) {
    await client.query("ROLLBACK");

    // If we claimed an idempotency key but the charge failed, release it
    // so the client can retry with the same key
    if (idempotencyKey) {
      await redis.del(`idem:${idempotencyKey}`);
    }

    throw err;
  } finally {
    client.release();
  }

  // --- Step 5: Cache the successful result for idempotency ---
  if (idempotencyKey) {
    await redis.set(`idem:${idempotencyKey}`, JSON.stringify(result), "EX", 3600);
  }

  return result;
}

/**
 * Process a payment webhook with full idempotency:
 * 1. UNIQUE constraint on provider_event_id prevents duplicate processing
 * 2. Order status transition is guarded (only PENDING -> PAID)
 * 3. Wrapped in a transaction for atomicity
 */
async function processPaymentWebhook({ providerEventId, orderId, eventType, payload }) {
  if (!providerEventId || !orderId || !eventType) {
    const error = new Error("providerEventId, orderId, and eventType are required");
    error.status = 400;
    throw error;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Insert event — returns null if duplicate (ON CONFLICT DO NOTHING)
    const event = await paymentsRepository.createWebhookEvent(
      { providerEventId, orderId, eventType, payload },
      client
    );

    if (!event) {
      // Duplicate webhook — already processed
      await client.query("COMMIT");
      return { accepted: true, duplicate: true };
    }

    if (eventType === "payment_succeeded") {
      await ordersRepository.markOrderAsPaid(orderId, client);
    } else if (eventType === "payment_failed") {
      await ordersRepository.markOrderAsFailed(orderId, client);
    }

    await client.query("COMMIT");
    return { accepted: true };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getOrderById(orderId) {
  const order = await ordersRepository.getOrderWithPayments(orderId);
  if (!order) {
    const error = new Error("Order not found");
    error.status = 404;
    throw error;
  }
  return order;
}

module.exports = {
  createOrder,
  chargeOrder,
  processPaymentWebhook,
  getOrderById,
};
