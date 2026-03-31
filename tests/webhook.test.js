const {
  setupDatabase,
  cleanDatabase,
  cleanRedis,
  teardownAll,
  createTestOrder,
  countWebhookEvents,
  getOrderStatus,
} = require("./helpers");

const ordersService = require("../src/services/ordersService");

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  await cleanDatabase();
  await cleanRedis();
});

afterAll(async () => {
  await teardownAll();
});

describe("processPaymentWebhook", () => {
  // =========================================================================
  // Happy path
  // =========================================================================
  test("processes a payment_succeeded webhook and marks order PAID", async () => {
    const order = await createTestOrder();

    const result = await ordersService.processPaymentWebhook({
      providerEventId: "evt-1",
      orderId: order.id,
      eventType: "payment_succeeded",
      payload: { foo: "bar" },
    });

    expect(result.accepted).toBe(true);
    expect(result.duplicate).toBeUndefined();

    const status = await getOrderStatus(order.id);
    expect(status).toBe("PAID");

    const eventCount = await countWebhookEvents("evt-1");
    expect(eventCount).toBe(1);
  });

  test("processes a payment_failed webhook and marks order FAILED", async () => {
    const order = await createTestOrder();

    await ordersService.processPaymentWebhook({
      providerEventId: "evt-fail-1",
      orderId: order.id,
      eventType: "payment_failed",
      payload: {},
    });

    const status = await getOrderStatus(order.id);
    expect(status).toBe("FAILED");
  });

  // =========================================================================
  // Bug #4: Webhook deduplication not enforced — same providerEventId
  // processed multiple times creating duplicate events.
  // =========================================================================
  test("deduplicates webhooks with the same providerEventId", async () => {
    const order = await createTestOrder();
    const eventId = "evt-dedup-test";

    const first = await ordersService.processPaymentWebhook({
      providerEventId: eventId,
      orderId: order.id,
      eventType: "payment_succeeded",
      payload: {},
    });

    const second = await ordersService.processPaymentWebhook({
      providerEventId: eventId,
      orderId: order.id,
      eventType: "payment_succeeded",
      payload: {},
    });

    expect(first.accepted).toBe(true);
    expect(first.duplicate).toBeUndefined();
    expect(second.accepted).toBe(true);
    expect(second.duplicate).toBe(true);

    // Only one event record should exist
    const eventCount = await countWebhookEvents(eventId);
    expect(eventCount).toBe(1);
  });

  test("concurrent duplicate webhooks produce exactly one event record", async () => {
    const order = await createTestOrder();
    const eventId = "evt-concurrent-dedup";

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        ordersService.processPaymentWebhook({
          providerEventId: eventId,
          orderId: order.id,
          eventType: "payment_succeeded",
          payload: {},
        })
      )
    );

    // All should succeed (either as new or duplicate)
    const successes = results.filter((r) => r.status === "fulfilled");
    expect(successes.length).toBe(10);

    // Only one event in the DB
    const eventCount = await countWebhookEvents(eventId);
    expect(eventCount).toBe(1);

    // Order is PAID
    const status = await getOrderStatus(order.id);
    expect(status).toBe("PAID");
  });

  // =========================================================================
  // Bug #5: No status validation — original code could transition
  // FAILED -> PAID or PAID -> PAID indiscriminately.
  // The fix uses WHERE status = 'PENDING' on the UPDATE.
  // =========================================================================
  test("does not transition a FAILED order to PAID via webhook", async () => {
    const order = await createTestOrder({ status: "FAILED" });

    await ordersService.processPaymentWebhook({
      providerEventId: "evt-stale-1",
      orderId: order.id,
      eventType: "payment_succeeded",
      payload: {},
    });

    // Should still be FAILED
    const status = await getOrderStatus(order.id);
    expect(status).toBe("FAILED");
  });

  test("does not transition a PAID order to FAILED via webhook", async () => {
    const order = await createTestOrder({ status: "PAID" });

    await ordersService.processPaymentWebhook({
      providerEventId: "evt-stale-2",
      orderId: order.id,
      eventType: "payment_failed",
      payload: {},
    });

    // Should still be PAID
    const status = await getOrderStatus(order.id);
    expect(status).toBe("PAID");
  });

  // =========================================================================
  // Input validation
  // =========================================================================
  test("rejects webhook with missing fields", async () => {
    await expect(
      ordersService.processPaymentWebhook({
        providerEventId: null,
        orderId: 1,
        eventType: "payment_succeeded",
      })
    ).rejects.toMatchObject({ status: 400 });
  });
});
