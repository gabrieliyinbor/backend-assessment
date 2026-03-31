const {
  setupDatabase,
  cleanDatabase,
  cleanRedis,
  teardownAll,
  createTestOrder,
  countPaymentsForOrder,
  getOrderStatus,
  pool,
} = require("./helpers");

const ordersService = require("../src/services/ordersService");
const paymentGateway = require("../src/services/paymentGateway");

// Mock the payment gateway to control timing and failures
jest.mock("../src/services/paymentGateway");

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  await cleanDatabase();
  await cleanRedis();
  paymentGateway.charge.mockReset();
  paymentGateway.charge.mockImplementation(async ({ orderId, amount }) => ({
    providerTxnId: `txn_test_${orderId}_${Date.now()}`,
    chargedAmount: amount,
    settledAt: new Date().toISOString(),
  }));
});

afterAll(async () => {
  await teardownAll();
});

describe("chargeOrder", () => {
  // =========================================================================
  // Happy path
  // =========================================================================
  test("charges a PENDING order successfully", async () => {
    const order = await createTestOrder();
    const result = await ordersService.chargeOrder({ orderId: order.id });

    expect(result.order.status).toBe("PAID");
    expect(result.payment.status).toBe("SUCCESS");
    expect(result.payment.orderId).toBe(order.id);

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });

  // =========================================================================
  // Bug #1: Double-charging under concurrency
  // Without FOR UPDATE locking, two concurrent chargeOrder calls for the
  // same order both read status=PENDING, both call the gateway, both insert
  // payment records => double-charge.
  // =========================================================================
  test("prevents double-charge when concurrent requests hit the same order", async () => {
    const order = await createTestOrder();

    // Add a small delay to the gateway to widen the race window
    paymentGateway.charge.mockImplementation(async ({ orderId, amount }) => {
      await new Promise((r) => setTimeout(r, 50));
      return {
        providerTxnId: `txn_${orderId}_${Date.now()}_${Math.random()}`,
        chargedAmount: amount,
        settledAt: new Date().toISOString(),
      };
    });

    // Fire 5 concurrent charge requests for the same order
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        ordersService.chargeOrder({ orderId: order.id })
      )
    );

    const successes = results.filter((r) => r.status === "fulfilled");
    const failures = results.filter((r) => r.status === "rejected");

    // Exactly one should succeed; the rest should get 409
    expect(successes).toHaveLength(1);
    expect(failures.length).toBe(4);
    failures.forEach((f) => {
      expect(f.reason.status).toBe(409);
    });

    // Only one payment record should exist
    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);

    // Order should be PAID
    const status = await getOrderStatus(order.id);
    expect(status).toBe("PAID");
  });

  // =========================================================================
  // Bug #2: Non-atomic idempotency key — two requests with same key
  // could both see the key as absent and proceed.
  // =========================================================================
  test("idempotency key returns cached result on retry", async () => {
    const order = await createTestOrder();
    const key = "test-idem-key-123";

    const first = await ordersService.chargeOrder({
      orderId: order.id,
      idempotencyKey: key,
    });
    const second = await ordersService.chargeOrder({
      orderId: order.id,
      idempotencyKey: key,
    });

    // Both should return identical results
    expect(first.order.id).toBe(second.order.id);
    expect(first.payment.id).toBe(second.payment.id);

    // Only one payment record should exist
    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });

  test("concurrent requests with same idempotency key produce only one charge", async () => {
    const order = await createTestOrder();
    const key = "concurrent-idem-key";

    paymentGateway.charge.mockImplementation(async ({ orderId, amount }) => {
      await new Promise((r) => setTimeout(r, 100));
      return {
        providerTxnId: `txn_${orderId}_${Date.now()}`,
        chargedAmount: amount,
        settledAt: new Date().toISOString(),
      };
    });

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        ordersService.chargeOrder({ orderId: order.id, idempotencyKey: key })
      )
    );

    const successes = results.filter((r) => r.status === "fulfilled");

    // At most one success (the others get 409 for duplicate or order-already-charged)
    expect(successes.length).toBeLessThanOrEqual(1);

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });

  // =========================================================================
  // Bug #3: No transaction — crash between createPayment and markOrderAsPaid
  // leaves orphaned payment records with order still PENDING.
  // The fix wraps both in a single DB transaction.
  // =========================================================================
  test("rolls back payment if order update fails (transaction atomicity)", async () => {
    const order = await createTestOrder();

    // Simulate: gateway succeeds, but we force an error after payment insert
    // by temporarily making markOrderAsPaid blow up
    const origMarkPaid = require("../src/repositories/ordersRepository").markOrderAsPaid;
    require("../src/repositories/ordersRepository").markOrderAsPaid = async () => {
      throw new Error("Simulated DB crash");
    };

    await expect(
      ordersService.chargeOrder({ orderId: order.id })
    ).rejects.toThrow("Simulated DB crash");

    // Restore
    require("../src/repositories/ordersRepository").markOrderAsPaid = origMarkPaid;

    // Because of the transaction, the payment should NOT exist either
    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(0);

    // Order should still be PENDING
    const status = await getOrderStatus(order.id);
    expect(status).toBe("PENDING");
  });

  // =========================================================================
  // Status guard: cannot charge a non-PENDING order
  // =========================================================================
  test("rejects charge on already-PAID order", async () => {
    const order = await createTestOrder({ status: "PAID" });

    await expect(
      ordersService.chargeOrder({ orderId: order.id })
    ).rejects.toMatchObject({ status: 409 });

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(0);
  });

  test("rejects charge on FAILED order", async () => {
    const order = await createTestOrder({ status: "FAILED" });

    await expect(
      ordersService.chargeOrder({ orderId: order.id })
    ).rejects.toMatchObject({ status: 409 });
  });

  test("rejects charge on non-existent order", async () => {
    await expect(
      ordersService.chargeOrder({ orderId: 999999 })
    ).rejects.toMatchObject({ status: 404 });
  });

  // =========================================================================
  // Gateway failure: idempotency key should be released on failure
  // so the client can retry
  // =========================================================================
  test("releases idempotency key when gateway fails, allowing retry", async () => {
    const order = await createTestOrder();
    const key = "retry-after-fail";

    // First attempt: gateway fails
    paymentGateway.charge.mockRejectedValueOnce(
      Object.assign(new Error("Provider timeout"), { code: "PROVIDER_TIMEOUT" })
    );

    await expect(
      ordersService.chargeOrder({ orderId: order.id, idempotencyKey: key })
    ).rejects.toThrow("Provider timeout");

    // Second attempt: gateway succeeds (key was released)
    paymentGateway.charge.mockImplementationOnce(async ({ orderId, amount }) => ({
      providerTxnId: `txn_retry_${orderId}`,
      chargedAmount: amount,
      settledAt: new Date().toISOString(),
    }));

    const result = await ordersService.chargeOrder({
      orderId: order.id,
      idempotencyKey: key,
    });

    expect(result.order.status).toBe("PAID");
    expect(result.payment.status).toBe("SUCCESS");

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });
});
