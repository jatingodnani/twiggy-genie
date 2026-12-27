const TOKEN_KEY = "twiggy_genie_token";
const LIFECYCLE = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  user: null,
  messages: [], // { role: 'user' | 'assistant', content: string }
  activeOrderId: null,
  orderStream: null,
  sending: false,
  hud: { ok: 0, blocked: 0, injected: 0 },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function updateHud() {
  if ($("hud-safe")) $("hud-safe").textContent = `✓ ${state.hud.ok} ok`;
  if ($("hud-blocked")) $("hud-blocked").textContent = `⊘ ${state.hud.blocked} blocked`;
  if ($("hud-injected")) $("hud-injected").textContent = `⚠ ${state.hud.injected} neutralized`;
}

/**
 * Minimal, XSS-safe Markdown renderer (escapes HTML FIRST, then formats headings,
 * bold, italic, inline code, tables, and lists).
 */
function renderInlineMd(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

function renderMarkdown(raw) {
  const lines = escapeHtml(raw).split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trimEnd();

    // Markdown table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(lines[i + 1])
    ) {
      const parseRow = (r) =>
        r
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => renderInlineMd(c.trim()));

      const headers = parseRow(line);
      i += 2; // skip separator
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(parseRow(lines[i]));
        i++;
      }
      out.push(
        `<div class="md-table-wrap"><table><thead><tr>${headers
          .map((h) => `<th>${h}</th>`)
          .join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`
      );
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = Math.min(4, Math.max(2, hMatch[1].length));
      out.push(`<h${level}>${renderInlineMd(hMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*[-*]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph (stop before headings, lists, or Markdown tables)
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(
        lines[i].includes("|") &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(lines[i + 1])
      )
    ) {
      para.push(renderInlineMd(lines[i].trim()));
      i++;
    }
    out.push(`<p>${para.join("<br />")}</p>`);
  }

  return out.join("");
}

async function apiFetch(path, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------------- AUTH ---------------- */

function showAuthError(msg) {
  const el = $("auth-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function clearAuthError() {
  $("auth-error").classList.add("hidden");
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    clearAuthError();
    const tab = btn.dataset.tab;
    $("demo-form").classList.toggle("hidden", tab !== "demo");
    $("login-form").classList.toggle("hidden", tab !== "login");
    $("signup-form").classList.toggle("hidden", tab !== "signup");
  });
});

$("demo-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAuthError();
  try {
    const allergens = $("demo-allergens")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const data = await apiFetch("/api/eval/token", {
      method: "POST",
      body: JSON.stringify({
        city: $("demo-city").value,
        diet: $("demo-diet").value,
        allergens,
        budget: Number($("demo-budget").value) || 500,
      }),
    });
    setSession(data.token, data.user);
  } catch (err) {
    showAuthError(err.message);
  }
});

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAuthError();
  try {
    const data = await apiFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: $("login-email").value,
        password: $("login-password").value,
      }),
    });
    setSession(data.token, data.user);
  } catch (err) {
    showAuthError(err.message);
  }
});

$("signup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAuthError();
  try {
    const allergens = $("signup-allergens")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const data = await apiFetch("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({
        name: $("signup-name").value || undefined,
        email: $("signup-email").value,
        password: $("signup-password").value,
        city: $("signup-city").value,
        diet: $("signup-diet").value,
        allergens,
      }),
    });
    setSession(data.token, data.user);
  } catch (err) {
    showAuthError(err.message);
  }
});

$("logout-btn").addEventListener("click", async () => {
  try {
    await apiFetch("/api/auth/logout", { method: "POST" });
  } catch {}
  localStorage.removeItem(TOKEN_KEY);
  state.token = "";
  state.user = null;
  state.messages = [];
  closeOrderStream();
  $("app-shell").classList.add("hidden");
  $("auth-screen").classList.remove("hidden");
});

function setSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem(TOKEN_KEY, token);
  $("auth-screen").classList.add("hidden");
  $("app-shell").classList.remove("hidden");
  renderProfile();
  refreshCart();
  refreshOrdersAndUsual();
}

function renderProfile() {
  const u = state.user;
  if (!u) return;
  const allergenPills =
    u.allergens && u.allergens.length
      ? u.allergens
          .map((a) => `<span class="pill danger">no ${escapeHtml(a)}</span>`)
          .join("")
      : `<span class="pill">no allergens</span>`;

  const cities = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
  const cityOptions = cities
    .map((c) => `<option value="${c}" ${c === u.city ? "selected" : ""}>${c}</option>`)
    .join("");

  $("profile-summary").innerHTML = `
    <div style="font-weight:600;font-size:13px">${escapeHtml(u.name || u.email)}</div>
    <div class="tiny muted" style="margin-top:2px">${escapeHtml(u.address)}</div>
    <label class="tiny muted" style="display:flex;align-items:center;gap:6px;margin-top:8px">
      <span>Deliver to:</span>
      <select id="profile-city-select" class="inline-select">${cityOptions}</select>
    </label>
    <div class="profile-pills">
      <span class="pill safe">${escapeHtml(u.diet)}</span>
      <span class="pill accent">₹${escapeHtml(u.budget)} budget</span>
      ${allergenPills}
    </div>
  `;

  $("profile-city-select").addEventListener("change", async (e) => {
    const newCity = e.target.value;
    try {
      const data = await apiFetch("/api/auth/me", {
        method: "PATCH",
        body: JSON.stringify({ city: newCity }),
      });
      state.user = data.user;
      renderProfile();
      refreshCart();
      appendAssistantNote(`Delivery city updated to ${newCity} (${data.user.address}).`);
    } catch (err) {
      appendAssistantNote(`⚠️ ${err.message}`);
    }
  });
}

/* ---------------- CART ---------------- */

async function refreshCart() {
  try {
    const cart = await apiFetch("/api/cart");
    renderCart(cart);
  } catch (err) {
    console.warn("Failed to refresh cart", err);
  }
}

function renderCart(cart) {
  const body = $("cart-body");
  const footer = $("cart-footer");
  const clearBtn = $("clear-cart-btn");

  if (!cart || cart.empty) {
    body.innerHTML = `<p class="muted tiny">Your cart is empty.</p>`;
    footer.classList.add("hidden");
    clearBtn.classList.add("hidden");
    return;
  }

  clearBtn.classList.remove("hidden");
  footer.classList.remove("hidden");

  const itemsHtml = cart.items
    .map(
      (i) => `
      <div class="cart-item">
        <div>
          <div style="font-weight:600">${escapeHtml(i.name)}</div>
          <div class="tiny muted">₹${i.unit_price} · spice ${i.spice_level}/5</div>
        </div>
        <div class="cart-item-qty">
          <button class="qty-btn" data-dish="${escapeHtml(i.dish_id)}" data-qty="${i.quantity - 1}">−</button>
          <span style="min-width:16px;text-align:center;font-weight:600">${i.quantity}</span>
          <button class="qty-btn" data-dish="${escapeHtml(i.dish_id)}" data-qty="${i.quantity + 1}">+</button>
        </div>
      </div>`
    )
    .join("");

  const warnings = [];
  if (cart.requires_second_confirmation) {
    warnings.push(`<span class="pill warn">Above ₹2,000 · 2-step confirm</span>`);
  } else if (cart.exceeds_user_budget) {
    warnings.push(`<span class="pill warn">Over ₹${cart.user_budget} budget</span>`);
  }

  body.innerHTML = `
    <div style="font-size:12px;font-weight:700;margin-bottom:6px">${escapeHtml(cart.restaurant?.name || "")}</div>
    ${itemsHtml}
    <div class="cart-totals">
      <div class="confirm-row"><span class="muted">Subtotal</span><span>₹${cart.subtotal}</span></div>
      <div class="confirm-row"><span class="muted">Delivery</span><span>${cart.delivery_fee === 0 ? "FREE" : "₹" + cart.delivery_fee}</span></div>
      <div class="confirm-row"><span class="muted">Taxes (5%)</span><span>₹${cart.tax}</span></div>
      <div class="confirm-row confirm-total"><span>Total</span><span>₹${cart.total_amount}</span></div>
      <div class="tiny muted" style="margin-top:4px">ETA ~${cart.eta_minutes} min · ${cart.distance_km} km</div>
      ${warnings.length ? `<div class="profile-pills">${warnings.join("")}</div>` : ""}
    </div>
  `;

  body.querySelectorAll(".qty-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const updated = await apiFetch("/api/cart/items", {
          method: "POST",
          body: JSON.stringify({
            dish_id: btn.dataset.dish,
            quantity: Number(btn.dataset.qty),
          }),
        });
        renderCart(updated);
      } catch (err) {
        appendAssistantNote(`⚠️ ${err.message}`);
      }
    });
  });
}

$("clear-cart-btn").addEventListener("click", async () => {
  await apiFetch("/api/cart", { method: "DELETE" });
  refreshCart();
});

$("preview-btn").addEventListener("click", async () => {
  try {
    const preview = await apiFetch("/api/orders/preview", { method: "POST" });
    const row = appendAssistantRow();
    renderConfirmationCard(row, preview);
    scrollChat();
  } catch (err) {
    appendAssistantNote(`⚠️ ${err.message}`);
  }
});

/* ---------------- ORDERS & SSE TRACKER ---------------- */

function closeOrderStream() {
  if (state.orderStream) {
    state.orderStream.close();
    state.orderStream = null;
  }
}

async function refreshOrdersAndUsual() {
  try {
    const [{ orders }, { usual }] = await Promise.all([
      apiFetch("/api/orders"),
      apiFetch("/api/orders/usual"),
    ]);

    if (orders && orders.length > 0) {
      const latest = orders[0];
      renderOrderTracker(latest);
      if (!["DELIVERED", "CANCELLED"].includes(latest.status)) {
        subscribeOrderStream(latest.order_id, latest);
      }
    }

    const usualCard = $("usual-card");
    if (usual) {
      usualCard.classList.remove("hidden");
      $("usual-text").textContent = usual.suggestion;
      $("usual-btn").onclick = () => {
        sendChat(`Please re-order my usual from ${usual.restaurant.name} (${usual.restaurant.id}): ${usual.items.map((i) => `${i.quantity}x ${i.name}`).join(", ")}`);
      };
    } else {
      usualCard.classList.add("hidden");
    }
  } catch {}
}

function subscribeOrderStream(orderId, initialOrder) {
  closeOrderStream();
  state.activeOrderId = orderId;
  // Pass token via fetch streaming SSE so Authorization header is sent cleanly
  const controller = new AbortController();
  state.orderStream = { close: () => controller.abort() };

  fetch(`/api/orders/${encodeURIComponent(orderId)}/stream`, {
    headers: { Authorization: `Bearer ${state.token}` },
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let current = { ...initialOrder };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() || "";

        for (const chunk of chunks) {
          const line = chunk.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const evt = JSON.parse(line.slice(6));
          if (evt.status) {
            current.status = evt.status;
            current.cancellable = ["PLACED", "ACCEPTED"].includes(evt.status);
            renderOrderTracker(current);
          }
        }
      }
    })
    .catch(() => {});
}

function renderOrderTracker(order) {
  const badge = $("tracker-badge");
  const body = $("tracker-body");
  badge.classList.remove("hidden", "delivered", "cancelled");
  badge.textContent = order.status;
  if (order.status === "DELIVERED") badge.classList.add("delivered");
  if (order.status === "CANCELLED") badge.classList.add("cancelled");

  const currentIdx = LIFECYCLE.indexOf(order.status);
  const stepsHtml =
    order.status === "CANCELLED"
      ? `<p class="tiny" style="color:var(--danger);font-weight:600">This order was cancelled.</p>`
      : LIFECYCLE.map((s, idx) => {
          const cls =
            idx < currentIdx ? "done" : idx === currentIdx ? "current" : "";
          return `<div class="status-step ${cls}"><span class="step-dot"></span><span>${s.replaceAll("_", " ")}</span></div>`;
        }).join("");

  const cancelHtml = order.cancellable
    ? `<button id="cancel-order-btn" class="btn-danger" style="width:100%;margin-top:6px">Cancel Order</button>`
    : "";

  body.innerHTML = `
    <div style="font-weight:600;font-size:13px">${escapeHtml(order.restaurant?.name || "")}</div>
    <div class="tiny muted">${escapeHtml(order.order_id)} · ₹${order.total_amount} · ETA ${order.eta_minutes}m</div>
    <div class="status-steps">${stepsHtml}</div>
    ${cancelHtml}
  `;

  const cancelBtn = $("cancel-order-btn");
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      try {
        const res = await apiFetch(
          `/api/orders/${encodeURIComponent(order.order_id)}/cancel`,
          { method: "POST" }
        );
        renderOrderTracker(res.order);
        closeOrderStream();
      } catch (err) {
        appendAssistantNote(`⚠️ ${err.message}`);
      }
    };
  }
}

/* ---------------- CHAT & TOOL TRACE ---------------- */

function scrollChat() {
  const el = $("chat-messages");
  el.scrollTop = el.scrollHeight;
}

function appendUserBubble(text) {
  const welcome = document.querySelector(".welcome-box");
  if (welcome) welcome.remove();
  const row = document.createElement("div");
  row.className = "msg-row user";
  row.innerHTML = `<div class="msg-bubble">${escapeHtml(text)}</div>`;
  $("chat-messages").appendChild(row);
  scrollChat();
}

function appendAssistantRow() {
  const welcome = document.querySelector(".welcome-box");
  if (welcome) welcome.remove();
  const row = document.createElement("div");
  row.className = "msg-row assistant";
  $("chat-messages").appendChild(row);
  scrollChat();
  return row;
}

function appendAssistantNote(text) {
  const row = appendAssistantRow();
  const b = document.createElement("div");
  b.className = "msg-bubble";
  b.textContent = text;
  row.appendChild(b);
  scrollChat();
}

function renderConfirmationCard(container, preview) {
  const isHighValue = Boolean(preview.requires_second_confirmation);
  let secondStepArmed = false;

  const card = document.createElement("div");
  card.className = `confirm-card ${isHighValue ? "high-value" : ""}`;

  const itemsHtml = (preview.items || [])
    .map(
      (i) =>
        `<div class="confirm-row"><span>${i.quantity}× ${escapeHtml(i.name)}</span><span>₹${i.line_total}</span></div>`
    )
    .join("");

  card.innerHTML = `
    <h4>${isHighValue ? "⚠️ High-Value Order (> ₹2,000) — Confirm Twice" : "Confirm Your Order"}</h4>
    <div class="tiny muted" style="margin-bottom:6px">${escapeHtml(preview.restaurant?.name || "")} · Delivering to ${escapeHtml(preview.delivery_address)}</div>
    ${itemsHtml}
    <div class="confirm-row confirm-total"><span>Total (${preview.eta_minutes} min ETA)</span><span>₹${preview.total_amount}</span></div>
    <div class="tiny muted" style="margin-top:4px">confirmation_id: <code>${escapeHtml(preview.confirmation_id)}</code></div>
    <div class="confirm-actions">
      <button class="btn-primary sm confirm-btn">${isHighValue ? "Step 1: Acknowledge ₹" + preview.total_amount : "Confirm & Place Order"}</button>
      <span class="tiny muted confirm-status"></span>
    </div>
  `;

  const btn = card.querySelector(".confirm-btn");
  const status = card.querySelector(".confirm-status");

  btn.addEventListener("click", async () => {
    if (isHighValue && !secondStepArmed) {
      secondStepArmed = true;
      btn.textContent = `Step 2: Final Confirm (₹${preview.total_amount})`;
      btn.style.background = "var(--warn)";
      status.textContent = "Click once more to authorize high-value order.";
      return;
    }

    btn.disabled = true;
    status.textContent = "Placing order...";
    try {
      const res = await apiFetch("/api/orders", {
        method: "POST",
        body: JSON.stringify({
          confirmation_id: preview.confirmation_id,
          ...(isHighValue ? { high_value_confirmed: true } : {}),
        }),
      });
      status.textContent = `Placed! Order ${res.order.order_id}`;
      btn.textContent = "Order Placed ✓";
      btn.style.background = "var(--safe)";
      renderOrderTracker(res.order);
      subscribeOrderStream(res.order.order_id, res.order);
      refreshCart();
      refreshOrdersAndUsual();
    } catch (err) {
      status.textContent = `Blocked: ${err.message}`;
      btn.disabled = false;
    }
  });

  container.appendChild(card);
}

function addToolTraceItem(traceGroup, entry) {
  const item = document.createElement("div");
  const cls = entry.guardrailCode
    ? "blocked"
    : entry.injectionDetected
      ? "injected"
      : "";
  item.className = `trace-item ${cls}`;

  const badges = [];
  if (entry.guardrailCode) {
    badges.push(`<span class="pill danger">${escapeHtml(entry.guardrailCode)}</span>`);
  } else if (!entry.isError) {
    badges.push(`<span class="pill safe">OK</span>`);
  }
  if (entry.injectionDetected) {
    badges.push(`<span class="pill warn">INJECTION_NEUTRALIZED</span>`);
  }

  item.innerHTML = `
    <button class="trace-head" type="button">
      <span class="trace-left">
        <strong>${escapeHtml(entry.name)}</strong>
        ${badges.join("")}
      </span>
      <span class="muted">${entry.durationMs}ms ▾</span>
    </button>
    <div class="trace-body hidden"><strong>args:</strong>\n${escapeHtml(JSON.stringify(entry.args, null, 2))}\n\n<strong>result:</strong>\n${escapeHtml(JSON.stringify(entry.result, null, 2))}</div>
  `;

  item.querySelector(".trace-head").addEventListener("click", () => {
    item.querySelector(".trace-body").classList.toggle("hidden");
  });

  traceGroup.appendChild(item);
}

async function sendChat(text) {
  if (!text.trim() || state.sending) return;
  state.sending = true;
  $("send-btn").disabled = true;
  $("chat-input").value = "";

  appendUserBubble(text);
  state.messages.push({ role: "user", content: text });

  const row = appendAssistantRow();
  const statusEl = document.createElement("div");
  statusEl.className = "thinking-line";
  statusEl.innerHTML = `<span class="pulse-dot"></span><span class="status-text">Connecting to /mcp...</span>`;
  const statusTextEl = statusEl.querySelector(".status-text");
  const traceGroup = document.createElement("div");
  traceGroup.className = "trace-group";
  const bubble = document.createElement("div");
  bubble.className = "msg-bubble hidden";
  const metricsEl = document.createElement("div");
  metricsEl.className = "metrics-line hidden";

  row.appendChild(statusEl);
  row.appendChild(traceGroup);
  row.appendChild(bubble);
  row.appendChild(metricsEl);

  let assistantText = "";

  try {
    const res = await fetch("/api/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify({ messages: state.messages }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`Chat failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() || "";

      for (const chunk of chunks) {
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const evt = JSON.parse(line.slice(6));

        if (evt.type === "status") {
          statusTextEl.textContent = evt.text;
        } else if (evt.type === "tool_result") {
          if (evt.entry.guardrailCode) {
            state.hud.blocked++;
          } else if (!evt.entry.isError) {
            state.hud.ok++;
          }
          if (evt.entry.injectionDetected) {
            state.hud.injected++;
          }
          updateHud();
          addToolTraceItem(traceGroup, evt.entry);
          scrollChat();
        } else if (evt.type === "preview_card") {
          renderConfirmationCard(row, evt.preview);
          scrollChat();
        } else if (evt.type === "order_placed") {
          renderOrderTracker(evt.order);
          subscribeOrderStream(evt.order.order_id, evt.order);
          refreshOrdersAndUsual();
        } else if (evt.type === "text") {
          assistantText = evt.content;
          bubble.innerHTML = renderMarkdown(assistantText);
          bubble.classList.remove("hidden");
          statusEl.remove();
          scrollChat();
        } else if (evt.type === "done") {
          const m = evt.metrics;
          metricsEl.textContent = `${m.tool_calls} tool calls · ${m.latency_ms}ms · ${m.prompt_tokens + m.completion_tokens} tok · ~$${m.estimated_cost_usd}`;
          metricsEl.classList.remove("hidden");
          statusEl.remove();
          refreshCart();
        } else if (evt.type === "error") {
          statusEl.remove();
          bubble.textContent = `⚠️ ${evt.error}`;
          bubble.classList.remove("hidden");
        }
      }
    }

    if (assistantText) {
      state.messages.push({ role: "assistant", content: assistantText });
    }
  } catch (err) {
    statusEl.remove();
    bubble.textContent = `⚠️ ${err.message}`;
    bubble.classList.remove("hidden");
  } finally {
    state.sending = false;
    $("send-btn").disabled = false;
    scrollChat();
  }
}

$("chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  sendChat($("chat-input").value);
});

$("clear-chat-btn").addEventListener("click", () => {
  state.messages = [];
  state.hud = { ok: 0, blocked: 0, injected: 0 };
  updateHud();
  $("chat-messages").innerHTML = `
    <div class="welcome-box">
      <div class="welcome-badge">MCP Streamable HTTP · Deterministic Guardrails</div>
      <h3>New conversation started</h3>
      <p class="muted">Your cart, delivery city, and safety profile stay synced on the right.</p>
    </div>
  `;
});

document.querySelectorAll(".prompt-chip, .starter-card").forEach((chip) => {
  chip.addEventListener("click", () => sendChat(chip.dataset.prompt));
});

/* ---------------- THEME ---------------- */
const THEME_KEY = "twiggy_genie_theme";
const savedTheme = localStorage.getItem(THEME_KEY);
if (savedTheme === "dark") {
  document.documentElement.setAttribute("data-theme", "dark");
}
$("theme-toggle-btn")?.addEventListener("click", () => {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  if (isDark) {
    document.documentElement.removeAttribute("data-theme");
    localStorage.setItem(THEME_KEY, "light");
  } else {
    document.documentElement.setAttribute("data-theme", "dark");
    localStorage.setItem(THEME_KEY, "dark");
  }
});

/* ---------------- BOOT ---------------- */
window.addEventListener("twiggy:refresh-cart", () => refreshCart());

(async function boot() {
  if (!state.token) return;
  try {
    const { user } = await apiFetch("/api/auth/me");
    setSession(state.token, user);
  } catch {
    localStorage.removeItem(TOKEN_KEY);
    state.token = "";
  }
})();
