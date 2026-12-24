require("dotenv").config();

const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const { createClient } = require("@supabase/supabase-js");
const { hasNewYorkRegistration, taxOptions, checkoutTotals, saveCheckoutDetails } = require("./checkout-tax");

const PORT = Number(process.env.PORT || 3000);
// This shop is registered for NY sales tax. Only an explicit rollback disables it.
const STRIPE_TAX_ENABLED = process.env.STRIPE_TAX_ENABLED !== "false";
const SLICES_PICKUP_FEE = 1;
const HOUSE_DELIVERY_FEE = 5;
const PUBLIC_SITE_URL = process.env.PUBLIC_SITE_URL || "http://localhost:8000";
const IMAGE_BUCKET = process.env.SUPABASE_IMAGE_BUCKET || "mug-images";
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || "";
const RESEND_REPLY_TO = process.env.RESEND_REPLY_TO || "";
const HOURLY_ORDER_SUMMARY_FUNCTION_URL =
  process.env.SUPABASE_URL
    ? `${process.env.SUPABASE_URL}/functions/v1/hourly-order-summary-text`
    : "";

const PRODUCT_CATALOG = {
  "sig-mug": { name: "Custom Travel Mug", unitPrice: 16.99 },
  "wood-frame": { name: "Custom Photo Frame", unitPrice: 27.99 },
  "fridge-magnet": {
    name: "Custom Fridge or Locker Magnets",
    unitPrice: 6,
    bulkUnitPrice: 5,
    bulkMinQuantity: 2,
  },
};

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;
const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
    : null;

const app = express();

app.use(
  cors({
    origin: true,
  }),
);

app.get("/", (_request, response) => {
  response.type("text/plain").send("Rivertowns Custom Creations backend is running.");
});

app.get("/api/health", (_request, response) => {
  response.set("Cache-Control", "no-store");
  response.json({
    ok: true,
    collectAddressInStripe: STRIPE_TAX_ENABLED,
    stripeConfigured: Boolean(stripe),
    supabaseConfigured: Boolean(supabase),
    emailConfigured: Boolean(RESEND_API_KEY && RESEND_FROM_EMAIL),
  });
});

async function triggerHostedOrderSummary(sessionId) {
  if (!HOURLY_ORDER_SUMMARY_FUNCTION_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return;
  }

  const response = await fetch(HOURLY_ORDER_SUMMARY_FUNCTION_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    },
    body: JSON.stringify({
      sessionId,
      trigger: "stripe-webhook",
    }),
  });

  if (!response.ok) {
    throw new Error(`Hosted order summary trigger failed: ${await response.text()}`);
  }
}

app.post(
  "/api/stripe-webhook",
  express.raw({ type: "application/json" }),
  async (request, response) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
      response.status(500).json({ error: "Stripe webhook is not configured yet." });
      return;
    }

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        request.body,
        request.headers["stripe-signature"],
        process.env.STRIPE_WEBHOOK_SECRET,
      );
    } catch (error) {
      response.status(400).send(`Webhook signature check failed: ${error.message}`);
      return;
    }

    if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type) && supabase) {
      const session = event.data.object;
      if (session.payment_status !== "paid") {
        response.json({ received: true });
        return;
      }
      if (session.metadata?.store_checkout === "rivertowns-tax") {
        try {
          await saveCheckoutDetails(supabase, session);
        } catch (error) {
          console.error("Could not save checkout totals", error.message);
          response.status(500).json({ error: "Could not finalize order." });
          return;
        }
      }
      const { data: updatedOrders, error: updateError } = await supabase
        .from("orders")
        .update({
          payment_status: "paid",
          stripe_payment_intent_id: session.payment_intent || null,
        })
        .eq("stripe_checkout_session_id", session.id)
        .select("id");

      if (updateError) {
        console.error("Order payment update failed", updateError);
        response.status(500).json({ error: "Failed to mark order as paid." });
        return;
      }

      if (!updatedOrders || updatedOrders.length === 0) {
        console.error("Order payment update matched no rows", {
          stripe_checkout_session_id: session.id,
        });
        response.status(500).json({ error: "No matching order found for completed checkout." });
        return;
      }

      try {
        await triggerHostedOrderSummary(session.id);
      } catch (error) {
        console.error("Hosted order summary trigger failed", error);
      }
    }

    response.json({ received: true });
  },
);

app.use(express.json({ limit: "25mb" }));

function getProductDefinition(productId) {
  return PRODUCT_CATALOG[String(productId || "").trim()] || null;
}

function getOrderDelivery(item) {
  const deliveryLabel = String(item.deliveryLabel || "Delivery to house").trim();
  const deliveryOption =
    deliveryLabel === "Delivery in person by Eli"
      ? "eli"
      : deliveryLabel === "Delivery in person by Zev"
        ? "zev"
        : "house";
  const normalizedLabel =
    deliveryOption === "eli"
      ? "Delivery in person by Eli"
      : deliveryOption === "zev"
        ? "Delivery in person by Zev"
        : "Delivery to house";

  return {
    deliveryOption,
    deliveryLabel: normalizedLabel,
    deliveryFee: deliveryOption === "house" ? HOUSE_DELIVERY_FEE : 0,
    address: deliveryOption === "house" ? String(item.address || "").trim() || null : null,
  };
}

function toCents(amount) {
  return Math.round(Number(amount || 0) * 100);
}

function buildNormalizedOrder(rawItem, orderDelivery, itemIndex) {
  const product = getProductDefinition(rawItem.productId);

  if (!product) {
    throw new Error(`Unknown product: ${rawItem.productId || "missing"}`);
  }

  const quantity = Math.max(1, Number(rawItem.quantity || 1));
  const unitPrice =
    product.bulkUnitPrice != null && quantity >= (product.bulkMinQuantity || 2)
      ? product.bulkUnitPrice
      : product.unitPrice;
  const unitPriceCents = toCents(unitPrice);
  const deliveryFeeCents = itemIndex === 0 ? toCents(orderDelivery.deliveryFee) : 0;
  const itemSubtotalCents = unitPriceCents * quantity;

  return {
    product_id: String(rawItem.productId).trim(),
    product_name: product.name,
    unit_price: unitPriceCents,
    customer_name: String(rawItem.customerName || "").trim(),
    contact_info: String(rawItem.contactInfo || "").trim(),
    quantity,
    delivery_option: orderDelivery.deliveryOption,
    delivery_fee: deliveryFeeCents,
    total_amount: itemSubtotalCents + deliveryFeeCents,
    address: itemIndex === 0 ? orderDelivery.address : null,
    notes: String(rawItem.notes || "").trim() || null,
    image_name: String(rawItem.imageName || "").trim() || null,
    image_data_url: null,
    image_storage_path: null,
    image_public_url: null,
  };
}

function getFileExtension(fileName, mimeType) {
  const fileExtension = String(fileName || "").split(".").pop();

  if (fileExtension && fileExtension !== fileName) {
    return fileExtension.replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
  }

  if (mimeType === "image/jpeg") {
    return "jpg";
  }

  if (mimeType === "image/webp") {
    return "webp";
  }

  return "png";
}

function parseImageDataUrl(dataUrl) {
  const match = String(dataUrl || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);

  if (!match) {
    return null;
  }

  return {
    mimeType: match[1],
    buffer: Buffer.from(match[2], "base64"),
  };
}

async function uploadOrderImage(rawItem, sessionId, itemIndex) {
  if (!supabase) {
    return {};
  }

  const parsedImage = parseImageDataUrl(rawItem.imageDataUrl);

  if (!parsedImage) {
    return {};
  }

  const extension = getFileExtension(rawItem.imageName, parsedImage.mimeType);
  const productSlug = String(rawItem.productId || `item-${itemIndex + 1}`)
    .replace(/[^a-z0-9-]/gi, "-")
    .toLowerCase();
  const filePath = `${sessionId}/${productSlug}-${itemIndex + 1}.${extension}`;
  const { error } = await supabase.storage.from(IMAGE_BUCKET).upload(filePath, parsedImage.buffer, {
    contentType: parsedImage.mimeType,
    upsert: true,
  });

  if (error) {
    throw new Error(`Supabase image upload failed: ${error.message}`);
  }

  const { data } = supabase.storage.from(IMAGE_BUCKET).getPublicUrl(filePath);

  return {
    image_storage_path: filePath,
    image_public_url: data.publicUrl || null,
  };
}

async function persistCheckoutArtifacts(sessionId, normalizedItems, rawItems) {
  if (!supabase) {
    return;
  }

  const uploadResults = [];

  for (const [index, rawItem] of rawItems.entries()) {
    try {
      uploadResults[index] = await uploadOrderImage(rawItem, sessionId, index);
    } catch (error) {
      console.error(`Image upload failed for ${sessionId} item ${index + 1}`, error);
      uploadResults[index] = {};
    }
  }

  const rows = normalizedItems.map((item, index) => ({
    ...item,
    ...uploadResults[index],
    stripe_checkout_session_id: sessionId,
    payment_status: "pending",
  }));

  const { error } = await supabase.from("orders").insert(rows);
  if (error) {
    throw new Error(`Supabase insert failed: ${error.message}`);
  }
}

function formatCurrencyFromCents(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format((amount || 0) / 100);
}

function formatDeliveryOption(option) {
  if (option === "eli") {
    return "Delivery in person by Eli";
  }

  if (option === "zev") {
    return "Delivery in person by Zev";
  }

  return option === "house" ? "Delivery to house" : "Pick up at Slices";
}

function formatProductName(value, fallbackLabel) {
  if (!value) {
    return fallbackLabel;
  }

  return value === "Travel Mug" ? "Custom Travel Mug" : value;
}

function buildOrderEmailHtml(session, orders) {
  const firstOrder = orders[0];
  const itemRows = orders
    .map((order, index) => {
      const imageLink = order.image_public_url
        ? `<p><a href="${order.image_public_url}">View uploaded image</a></p>`
        : "";

      return `
        <li>
          <strong>${formatProductName(order.product_name, `Item ${index + 1}`)}</strong><br />
          Quantity: ${order.quantity}<br />
          ${order.notes ? `Notes: ${order.notes}<br />` : ""}
          ${imageLink}
        </li>
      `;
    })
    .join("");

  const addressLine = firstOrder.address
    ? `<p><strong>Address:</strong> ${firstOrder.address}</p>`
    : "";

  return `
    <h1>Thanks for your order!</h1>
    <p>We received your Rivertowns Custom Creations order.</p>
    <p><strong>Customer:</strong> ${firstOrder.customer_name}</p>
    <p><strong>Delivery:</strong> ${formatDeliveryOption(firstOrder.delivery_option)}</p>
    ${addressLine}
    <p><strong>Total paid:</strong> ${formatCurrencyFromCents(session.amount_total)}</p>
    <h2>Items</h2>
    <ul>${itemRows}</ul>
  `;
}

function buildOrderEmailText(session, orders) {
  const firstOrder = orders[0];
  const lines = [
    "Thanks for your order!",
    "We received your Rivertowns Custom Creations order.",
    `Customer: ${firstOrder.customer_name}`,
    `Delivery: ${formatDeliveryOption(firstOrder.delivery_option)}`,
  ];

  if (firstOrder.address) {
    lines.push(`Address: ${firstOrder.address}`);
  }

  lines.push(`Total paid: ${formatCurrencyFromCents(session.amount_total)}`);
  lines.push("Items:");

  orders.forEach((order, index) => {
    lines.push(`${formatProductName(order.product_name, `Item ${index + 1}`)}`);
    lines.push(`Quantity: ${order.quantity}`);

    if (order.notes) {
      lines.push(`Notes: ${order.notes}`);
    }

    if (order.image_public_url) {
      lines.push(`Uploaded image: ${order.image_public_url}`);
    }
  });

  return lines.join("\n");
}

async function sendConfirmationEmailForSession(session) {
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL || !supabase) {
    return;
  }

  const { data: orders, error } = await supabase
    .from("orders")
    .select("*")
    .eq("stripe_checkout_session_id", session.id)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Supabase order lookup failed: ${error.message}`);
  }

  if (!orders || orders.length === 0 || orders[0].confirmation_email_sent_at) {
    return;
  }

  const toEmail = session.customer_email || orders[0].contact_info;

  if (!toEmail) {
    return;
  }

  const emailResponse = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: RESEND_FROM_EMAIL,
      to: [toEmail],
      reply_to: RESEND_REPLY_TO || undefined,
      subject: "Your Rivertowns Custom Creations order",
      html: buildOrderEmailHtml(session, orders),
      text: buildOrderEmailText(session, orders),
    }),
  });

  if (!emailResponse.ok) {
    throw new Error(`Resend email failed: ${await emailResponse.text()}`);
  }

  await supabase
    .from("orders")
    .update({ confirmation_email_sent_at: new Date().toISOString() })
    .eq("stripe_checkout_session_id", session.id);
}

// Return only monetary amounts to the browser that was redirected from Stripe.
app.post("/api/checkout-totals", async (request, response) => {
  response.set("Cache-Control", "no-store");
  const id = request.body?.sessionId;
  if (!stripe || typeof id !== "string" || !/^cs_(test|live)_[a-zA-Z0-9]{10,150}$/.test(id)) {
    return response.sendStatus(400);
  }
  try {
    const session = await stripe.checkout.sessions.retrieve(id);
    if (session.metadata?.store_checkout !== "rivertowns-tax") return response.sendStatus(404);
    if (session.payment_status !== "paid") return response.sendStatus(409);
    response.json(checkoutTotals(session));
  } catch {
    response.sendStatus(502);
  }
});

app.post("/api/create-checkout-session", async (request, response) => {
  try {
    if (!stripe) {
      response.status(500).json({ error: "Stripe is not configured yet." });
      return;
    }

    const items = Array.isArray(request.body.items) ? request.body.items : [];

    if (items.length === 0) {
      response.status(400).json({ error: "Cart is empty." });
      return;
    }

    const orderDelivery = getOrderDelivery(items[0]);
    const normalizedItems = items.map((item, index) => buildNormalizedOrder(item, orderDelivery, index));
    const firstOrder = normalizedItems[0];

    if (!firstOrder.customer_name || !firstOrder.contact_info) {
      response.status(400).json({ error: "Customer name and email are required." });
      return;
    }

    if (!STRIPE_TAX_ENABLED && orderDelivery.deliveryOption === "house" && !orderDelivery.address) {
      response.status(400).json({ error: "Delivery address is required." });
      return;
    }

    if (STRIPE_TAX_ENABLED) {
      if (!supabase || !process.env.STRIPE_WEBHOOK_SECRET || !(await hasNewYorkRegistration(stripe))) {
        return response.status(503).json({ error: "Checkout is temporarily unavailable. Please contact the shop." });
      }
    }

    const lineItems = normalizedItems.map((item) => ({
      price_data: {
        currency: "usd",
        ...(STRIPE_TAX_ENABLED && { tax_behavior: "exclusive" }),
        product_data: {
          ...(STRIPE_TAX_ENABLED && { tax_code: "txcd_99999999" }),
          name: item.product_name,
          description: item.notes || `${item.product_name} order`,
        },
        unit_amount: item.unit_price,
      },
      quantity: item.quantity,
    }));

    const orderDeliveryFeeCents = toCents(orderDelivery.deliveryFee);

    if (!STRIPE_TAX_ENABLED && orderDeliveryFeeCents > 0) {
      lineItems.push({
        price_data: {
          currency: "usd",
          product_data: {
            name: orderDelivery.deliveryLabel,
          },
          unit_amount: orderDeliveryFeeCents,
        },
        quantity: 1,
      });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      integration_identifier: "rivertowns_checkout_jqmtwzbp",
      ...(STRIPE_TAX_ENABLED && taxOptions(orderDelivery)),
      line_items: lineItems,
      success_url: `${PUBLIC_SITE_URL}/success.html${STRIPE_TAX_ENABLED ? "#session_id={CHECKOUT_SESSION_ID}" : ""}`,
      cancel_url: `${PUBLIC_SITE_URL}/cancel.html`,
      customer_email: firstOrder.contact_info,
      metadata: {
        ...(STRIPE_TAX_ENABLED && { store_checkout: "rivertowns-tax" }),
        customer_name: firstOrder.customer_name,
        contact_info: firstOrder.contact_info,
      },
    });

    if (supabase) {
      try {
        await persistCheckoutArtifacts(session.id, normalizedItems, items);
      } catch (error) {
        console.error("Supabase order persistence failed", error);
        if (STRIPE_TAX_ENABLED) {
          return response.status(503).json({ error: "Could not save your order. Please retry." });
        }
      }
    }

    response.json({ url: session.url, ...(STRIPE_TAX_ENABLED && { sessionId: session.id }) });
  } catch (error) {
    console.error("Checkout session error", error.type, error.code);
    response.status(500).json({ error: "Could not create checkout session. Please contact the shop." });
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
