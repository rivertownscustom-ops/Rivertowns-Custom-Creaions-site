const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { checkoutTotals } = require("./checkout-tax");

const id = "cs_test_1234567890ABC";
const activeNY = { country: "US", country_options: { us: { state: "NY", type: "state_sales_tax" } } };
const cart = ["sig-mug", "fridge-magnet", "wood-frame"].map((productId, i) => ({
  productId, quantity: i === 1 ? 2 : 1, customerName: "Sample", contactInfo: "test@example.com",
  deliveryLabel: "Delivery to house", price: 1, tax: 0,
}));

// Exercise the real route handlers without opening sockets or loading shop credentials.
function shop({ enabled, registrations = [activeNY], status = "active" } = {}) {
  const routes = {};
  const rows = [];
  const calls = [];
  const session = {
    id, url: "https://example.com", currency: "usd", payment_status: "paid",
    automatic_tax: { status: "complete" }, total_details: { amount_tax: 502 },
    amount_subtotal: 5498, shipping_cost: { amount_subtotal: 500 }, amount_total: 6500,
    collected_information: { shipping_details: { address: {
      line1: "123 Example St", city: "Sample", state: "NY", postal_code: "12345", country: "US",
    } } },
  };
  const stripe = {
    tax: { settings: { retrieve: async () => ({ status }) }, registrations: { list: () => registrations } },
    checkout: { sessions: {
      create: async params => {
        calls.push(params);
        session.metadata = params.metadata;
        return session;
      },
      retrieve: async () => session,
    } },
    webhooks: { constructEvent: event => event },
  };
  const database = { from() {
    let patch;
    let matching = rows;
    return {
      insert(items) { rows.push(...items.map((item, i) => ({ ...item, id: i + 1 }))); return {}; },
      update(values) { patch = values; return this; },
      eq(key, value) { matching = matching.filter(row => row[key] === value); return this; },
      select() {
        if (patch) matching.forEach(row => Object.assign(row, patch));
        this.data = matching;
        return this;
      },
      order() { return this; }, limit() { return this; },
      single() { return { data: matching[0] }; },
    };
  } };
  const noop = () => {};
  const modules = {
    dotenv: { config: noop }, cors: noop, "./checkout-tax": require("./checkout-tax"),
    express: Object.assign(() => ({
      post: (path, ...handlers) => { routes[path] = handlers.at(-1); },
      use: noop, get: noop, listen: noop,
    }), { raw: noop, json: noop }),
    stripe: function Stripe() { return stripe; },
    "@supabase/supabase-js": { createClient: () => database },
  };
  vm.runInNewContext(readFileSync(require.resolve("./server.js"), "utf8"), {
    require: name => modules[name], console, fetch: async () => ({ ok: true }),
    process: { env: {
      ...(enabled !== undefined && { STRIPE_TAX_ENABLED: String(enabled) }),
      STRIPE_SECRET_KEY: "fake", STRIPE_WEBHOOK_SECRET: "fake",
      SUPABASE_URL: "https://example.com", SUPABASE_SERVICE_ROLE_KEY: "fake",
    } },
  });
  async function post(path, body) {
    const response = {
      code: 200, set: noop, status(code) { this.code = code; return this; },
      sendStatus(code) { this.code = code; }, json(value) { this.body = value; },
    };
    await routes["/api/" + path]({ body, headers: {} }, response);
    return response;
  }
  return { calls, rows, session, post, checkout: (items = cart) => post("create-checkout-session", { items }),
    webhook: type => post("stripe-webhook", { type, data: { object: session } }) };
}

test("missing NY registration, wrong region or incomplete settings block tax-enabled checkout", async () => {
  for (const config of [{ registrations: [] }, { registrations: [{ country: "CA", country_options: {} }] }, { status: "pending" }]) {
    const store = shop(config);
    assert.equal((await store.checkout()).code, 503);
    assert.equal(store.calls.length, 0);
  }
});

test("tax uses trusted catalog prices, bulk pricing and a single shipping charge", async () => {
  const store = shop();
  assert.equal((await store.checkout()).body.sessionId, id);
  const params = store.calls[0];
  assert.equal(params.automatic_tax.enabled, true);
  assert.equal(params.shipping_address_collection.allowed_countries[0], "US");
  assert.equal(params.shipping_options[0].shipping_rate_data.fixed_amount.amount, 500);
  assert.equal(params.shipping_options[0].shipping_rate_data.tax_code, "txcd_92010001");
  assert.equal(params.line_items.length, 3);
  params.line_items.forEach(({ price_data: price }, i) => {
    assert.equal(price.unit_amount, [1699, 500, 2799][i]);
    assert.equal(price.tax_behavior, "exclusive");
    assert.equal(price.product_data.tax_code, "txcd_99999999");
  });
  assert.match(params.success_url, /#session_id=\{CHECKOUT_SESSION_ID\}$/);
});

test("delayed and repeated payments apply tax only once and preserve the delivery address", async () => {
  const store = shop();
  await store.checkout();
  store.session.payment_status = "unpaid";
  await store.webhook("checkout.session.completed");
  assert.equal(store.rows[0].payment_status, "pending");
  assert.equal((await store.post("checkout-totals", { sessionId: id })).code, 409);
  store.session.payment_status = "paid";
  for (const type of ["checkout.session.async_payment_succeeded", "checkout.session.completed"]) {
    assert.equal((await store.webhook(type)).code, 200);
    assert.equal(store.rows.reduce((sum, r) => sum + r.total_amount, 0), 6500);
    assert.ok(store.rows.every(r => r.payment_status === "paid"));
    assert.ok(store.rows[0].address.includes("123 Example St"));
    assert.equal(store.rows[1].address, null);
  }
  assert.deepEqual((await store.post("checkout-totals", { sessionId: id })).body,
    { subtotal: 5498, tax: 502, shipping: 500, total: 6500 });
});

test("zero tax is valid, but missing and inconsistent totals are rejected", () => {
  const { session } = shop();
  session.total_details.amount_tax = 0;
  assert.throws(() => checkoutTotals(session));
  session.amount_total = 5998;
  assert.equal(checkoutTotals(session).tax, 0);
  delete session.total_details.amount_tax;
  assert.throws(() => checkoutTotals(session));
});

test("existing checkout still requires an address and charges delivery once when disabled", async () => {
  const store = shop({ enabled: false, registrations: [] });
  assert.equal((await store.checkout()).code, 400);
  assert.equal((await store.checkout([{ ...cart[0], address: "123 Example St" }])).code, 200);
  assert.equal(store.calls[0].automatic_tax, undefined);
  assert.equal(store.calls[0].line_items.length, 2);
  assert.equal(store.calls[0].line_items[1].price_data.unit_amount, 500);
});
