const request = require("supertest");
const app = require("../src/app");
const {
  setupDatabase,
  cleanDatabase,
  cleanRedis,
  teardownAll,
  createTestOrder,
  countPaymentsForOrder,
  getOrderStatus,
} = require("./helpers");

const paymentGateway = require("../src/services/paymentGateway");
jest.mock("../src/services/paymentGateway");

beforeAll(async () => {
  await setupDatabase();
});

beforeEach(async () => {
  await cleanDatabase();
  await cleanRedis();
  paymentGateway.charge.mockReset();
  paymentGateway.charge.mockImplementation(async ({ orderId, amount }) => ({
    providerTxnId: `txn_api_${orderId}_${Date.now()}`,
    chargedAmount: amount,
    settledAt: new Date().toISOString(),
  }));
});

afterAll(async () => {
  await teardownAll();
});

describe("API integration", () => {
  test("POST /orders creates a new order", async () => {
    const res = await request(app)
      .post("/orders")
      .send({ customerId: "cust_api_1", amount: 50.0 });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe("PENDING");
    expect(res.body.customerId).toBe("cust_api_1");
    expect(res.body.amount).toBe("50.00");
  });

  test("POST /orders rejects invalid input", async () => {
    const res = await request(app)
      .post("/orders")
      .send({ customerId: "", amount: -10 });

    expect(res.status).toBe(400);
  });

  test("GET /orders/:id returns order with payments", async () => {
    const order = await createTestOrder();
    const res = await request(app).get(`/orders/${order.id}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(order.id);
    expect(res.body.payments).toEqual([]);
  });

  test("GET /orders/:id returns 404 for missing order", async () => {
    const res = await request(app).get("/orders/999999");
    expect(res.status).toBe(404);
  });

  test("POST /payments/charge charges and returns order + payment", async () => {
    const order = await createTestOrder();
    const res = await request(app)
      .post("/payments/charge")
      .send({ orderId: order.id });

    expect(res.status).toBe(200);
    expect(res.body.order.status).toBe("PAID");
    expect(res.body.payment.status).toBe("SUCCESS");
  });

  test("POST /payments/charge with Idempotency-Key is idempotent", async () => {
    const order = await createTestOrder();
    const key = "api-idem-key";

    const res1 = await request(app)
      .post("/payments/charge")
      .set("Idempotency-Key", key)
      .send({ orderId: order.id });

    const res2 = await request(app)
      .post("/payments/charge")
      .set("Idempotency-Key", key)
      .send({ orderId: order.id });

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body.payment.id).toBe(res2.body.payment.id);

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });

  test("POST /payments/webhook processes and deduplicates", async () => {
    const order = await createTestOrder();

    const res1 = await request(app)
      .post("/payments/webhook")
      .send({
        providerEventId: "evt-api-1",
        orderId: order.id,
        eventType: "payment_succeeded",
        payload: {},
      });

    const res2 = await request(app)
      .post("/payments/webhook")
      .send({
        providerEventId: "evt-api-1",
        orderId: order.id,
        eventType: "payment_succeeded",
        payload: {},
      });

    expect(res1.status).toBe(200);
    expect(res1.body.accepted).toBe(true);
    expect(res2.status).toBe(200);
    expect(res2.body.duplicate).toBe(true);

    const status = await getOrderStatus(order.id);
    expect(status).toBe("PAID");
  });

  test("concurrent HTTP charges produce exactly one payment", async () => {
    const order = await createTestOrder();

    paymentGateway.charge.mockImplementation(async ({ orderId, amount }) => {
      await new Promise((r) => setTimeout(r, 50));
      return {
        providerTxnId: `txn_concurrent_${orderId}_${Date.now()}_${Math.random()}`,
        chargedAmount: amount,
        settledAt: new Date().toISOString(),
      };
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post("/payments/charge")
          .send({ orderId: order.id })
      )
    );

    const ok = responses.filter((r) => r.status === 200);
    const conflict = responses.filter((r) => r.status === 409);

    expect(ok).toHaveLength(1);
    expect(conflict).toHaveLength(4);

    const paymentCount = await countPaymentsForOrder(order.id);
    expect(paymentCount).toBe(1);
  });
});
