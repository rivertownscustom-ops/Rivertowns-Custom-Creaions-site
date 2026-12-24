// The store sells physical goods. Stripe uses the delivery address to determine tax.
async function hasNewYorkRegistration(stripe) {
  const settings = await stripe.tax.settings.retrieve();
  if (settings.status !== "active") return false;
  for await (const registration of stripe.tax.registrations.list({ status: "active", limit: 100 })) {
    const us = registration.country_options.us;
    if (registration.country === "US" && us?.state === "NY" && us.type === "state_sales_tax") {
      return true;
    }
  }
  return false;
}

function taxOptions(delivery) {
  return {
    automatic_tax: { enabled: true },
    shipping_address_collection: { allowed_countries: ["US"] },
    shipping_options: [{
      shipping_rate_data: {
        type: "fixed_amount",
        display_name: delivery.deliveryLabel,
        fixed_amount: { amount: Math.round(delivery.deliveryFee * 100), currency: "usd" },
        tax_code: "txcd_92010001",
        tax_behavior: "exclusive",
      },
    }],
  };
}

function checkoutTotals(session) {
  const tax = session.total_details?.amount_tax;
  const shipping = session.shipping_cost?.amount_subtotal;
  const subtotal = session.amount_subtotal;
  const total = session.amount_total;
  if (session.automatic_tax?.status !== "complete" || session.currency !== "usd" ||
      ![tax, shipping, subtotal, total].every(n => Number.isSafeInteger(n) && n >= 0) ||
      subtotal + shipping + tax !== total) {
    throw new Error("Incomplete or inconsistent Checkout totals");
  }
  return { subtotal, shipping, tax, total };
}

// Like delivery, store the session's tax once on the first row. Recompute from
// the trusted unit price so a retried webhook never adds tax a second time.
async function saveCheckoutDetails(supabase, session) {
  const { tax, shipping } = checkoutTotals(session);
  const address = (session.collected_information?.shipping_details || session.shipping_details)?.address;
  if (!address?.line1 || !address.city || !address.state || !address.postal_code || address.country !== "US") {
    throw new Error("Missing US delivery address");
  }
  const { data: first, error } = await supabase.from("orders")
    .select("id,unit_price,quantity,delivery_fee")
    .eq("stripe_checkout_session_id", session.id).order("id").limit(1).single();
  if (error) throw error;
  if (first.delivery_fee !== shipping) throw new Error("Delivery amount mismatch");
  const result = await supabase.from("orders").update({
    address: [address.line1, address.line2, address.city, address.state, address.postal_code]
      .filter(Boolean).join(", "),
    total_amount: first.unit_price * first.quantity + shipping + tax,
  }).eq("id", first.id).select("id").single();
  if (result.error) throw result.error;
}

module.exports = { hasNewYorkRegistration, taxOptions, checkoutTotals, saveCheckoutDetails };
