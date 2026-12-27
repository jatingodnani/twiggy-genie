/**
 * Bonus Pack UI Module:
 * 1. Voice Ordering (Web Speech API STT + TTS — zero dependencies)
 * 2. Smart Time-of-Day Suggestions (GET /api/suggestions)
 * 3. Group Orders (shared ?group=grp_... link + live SSE split)
 * 4. Built-in /mcp JSON-RPC Playground
 */

const TOKEN_KEY = "twiggy_genie_token";
const $ = (id) => document.getElementById(id);

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ---------------- 1. VOICE ORDERING (STT + TTS) ---------------- */

let ttsEnabled = false;
let lastSpokenText = "";

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let isListening = false;

if (SpeechRec && $("mic-btn")) {
  recognition = new SpeechRec();
  recognition.lang = "en-IN";
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  recognition.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || "";
    if (transcript) {
      $("chat-input").value = transcript;
      $("send-btn").click();
    }
  };
  recognition.onerror = () => stopListening();
  recognition.onend = () => stopListening();

  $("mic-btn").addEventListener("click", () => {
    if (isListening) {
      recognition.stop();
      stopListening();
    } else {
      isListening = true;
      $("mic-btn").classList.add("listening");
      recognition.start();
    }
  });
} else if ($("mic-btn")) {
  $("mic-btn").title = "Voice input not supported in this browser (use Chrome/Edge)";
  $("mic-btn").disabled = true;
  $("mic-btn").style.opacity = "0.4";
}

function stopListening() {
  isListening = false;
  $("mic-btn")?.classList.remove("listening");
}

$("tts-btn")?.addEventListener("click", () => {
  ttsEnabled = !ttsEnabled;
  $("tts-btn").textContent = ttsEnabled ? "🔊" : "🔇";
  $("tts-btn").classList.toggle("active-tts", ttsEnabled);
  if (!ttsEnabled) window.speechSynthesis?.cancel();
});

// Watch for new assistant bubbles and speak them aloud when TTS is enabled
const chatObserver = new MutationObserver(() => {
  if (!ttsEnabled || !window.speechSynthesis) return;
  const bubbles = document.querySelectorAll(".msg-row.assistant .msg-bubble:not(.hidden)");
  const latest = bubbles[bubbles.length - 1];
  const text = latest?.innerText?.trim();
  if (text && text !== lastSpokenText && !text.startsWith("⚠️")) {
    lastSpokenText = text;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text.slice(0, 350));
    utter.lang = "en-IN";
    window.speechSynthesis.speak(utter);
  }
});
if ($("chat-messages")) {
  chatObserver.observe($("chat-messages"), {
    childList: true,
    subtree: true,
    attributes: true,
  });
}

/* ---------------- 2. SMART TIME-OF-DAY SUGGESTIONS ---------------- */

async function loadSuggestions() {
  const token = getToken();
  const card = $("suggestions-card");
  if (!token || !card) return;
  try {
    const res = await fetch("/api/suggestions", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data.picks || data.picks.length === 0) {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    $("suggestions-slot").textContent = `${data.time_slot} · ${data.city}`;
    $("suggestions-greeting").textContent = data.greeting;
    $("suggestions-list").innerHTML = data.picks
      .map(
        (p) => `
        <button class="suggestion-item" data-dish="${escapeHtml(p.dish_id)}" data-name="${escapeHtml(p.name)}" data-rest="${escapeHtml(p.restaurant_id)}">
          <span style="font-size:12px;font-weight:600;color:var(--ink)">${escapeHtml(p.name)} · ₹${p.price}</span>
          <span class="tiny muted">${escapeHtml(p.restaurant_name)} · ⭐ ${p.rating} · ${p.prep_minutes}m prep</span>
        </button>`
      )
      .join("");

    $("suggestions-list").querySelectorAll(".suggestion-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("chat-input").value = `Add ${btn.dataset.name} (${btn.dataset.dish}) from ${btn.dataset.rest} to my cart`;
        $("send-btn").click();
      });
    });
  } catch {}
}

// Re-fetch suggestions when user logs in or switches city
setInterval(() => {
  if (getToken() && !$("app-shell").classList.contains("hidden")) {
    const hasCard = !$("suggestions-card").classList.contains("hidden");
    if (!hasCard) loadSuggestions();
  }
}, 2000);
document.addEventListener("change", (e) => {
  if (e.target?.id === "profile-city-select") {
    setTimeout(loadSuggestions, 400);
  }
});

/* ---------------- 3. GROUP ORDERS ---------------- */

let activeGroupId = null;
let groupStreamAbort = null;

function showGroupError(msg) {
  const el = $("group-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function clearGroupError() {
  $("group-error").classList.add("hidden");
}

$("group-open-btn")?.addEventListener("click", () => {
  clearGroupError();
  $("group-modal").classList.remove("hidden");
});
$("group-close-btn")?.addEventListener("click", () => {
  $("group-modal").classList.add("hidden");
});

$("group-create-btn")?.addEventListener("click", async () => {
  clearGroupError();
  const token = getToken();
  if (!token) return showGroupError("Please launch a demo session or log in first.");
  try {
    const res = await fetch("/api/groups", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        restaurant_id: $("group-restaurant-input").value.trim() || "R001",
        title: $("group-title-input").value.trim() || undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) return showGroupError(data.error || "Failed to create group.");
    renderGroup(data.group);
    connectGroupStream(data.group.id);
  } catch (err) {
    showGroupError(err.message);
  }
});

$("group-join-btn")?.addEventListener("click", async () => {
  clearGroupError();
  const code = $("group-join-input").value.trim();
  if (!code) return showGroupError("Enter a group code like grp_a1b2c3.");
  try {
    const res = await fetch(`/api/groups/${encodeURIComponent(code)}`);
    const data = await res.json();
    if (!res.ok) return showGroupError(data.error || "Group not found.");
    renderGroup(data.group);
    connectGroupStream(data.group.id);
  } catch (err) {
    showGroupError(err.message);
  }
});

$("group-copy-link-btn")?.addEventListener("click", async () => {
  if (!activeGroupId) return;
  const url = `${window.location.origin}/?group=${activeGroupId}`;
  await navigator.clipboard.writeText(url).catch(() => {});
  $("group-copy-link-btn").textContent = "Copied ✓";
  setTimeout(() => ($("group-copy-link-btn").textContent = "Copy Share Link"), 1500);
});

$("group-add-btn")?.addEventListener("click", async () => {
  clearGroupError();
  if (!activeGroupId) return;
  const memberName = $("group-member-input").value.trim() || "Friend";
  const dishId = $("group-dish-select")?.value;
  if (!dishId) return showGroupError("Please pick a dish from the menu dropdown.");
  const diet = $("group-diet-select").value;
  try {
    const res = await fetch(`/api/groups/${encodeURIComponent(activeGroupId)}/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        member_name: memberName,
        dish_id: dishId,
        quantity: 1,
        diet,
      }),
    });
    const data = await res.json();
    if (!res.ok) return showGroupError(data.error || "Could not add dish.");
    renderGroup(data.group);
  } catch (err) {
    showGroupError(err.message);
  }
});

$("group-checkout-btn")?.addEventListener("click", async () => {
  clearGroupError();
  if (!activeGroupId) return;
  const token = getToken();
  if (!token) return showGroupError("Only the logged-in host can checkout the group order.");
  try {
    const res = await fetch(`/api/groups/${encodeURIComponent(activeGroupId)}/checkout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) return showGroupError(data.error || "Could not checkout group order.");
    $("group-modal").classList.add("hidden");
    // Refresh live cart panel and trigger preview flow
    $("preview-btn")?.click();
    window.dispatchEvent(new Event("twiggy:refresh-cart"));
  } catch (err) {
    showGroupError(err.message);
  }
});

let loadedMenuForGroup = null;
async function loadGroupMenu(groupId) {
  if (loadedMenuForGroup === groupId) return;
  const sel = $("group-dish-select");
  if (!sel) return;
  try {
    const res = await fetch(`/api/groups/${encodeURIComponent(groupId)}/menu`);
    const data = await res.json();
    if (!res.ok || !Array.isArray(data.dishes)) return;
    loadedMenuForGroup = groupId;
    sel.innerHTML = data.dishes
      .map(
        (d) =>
          `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)} — ₹${d.price} (${escapeHtml(d.veg_type)}${d.jain_friendly ? ", Jain" : ""})</option>`
      )
      .join("");
  } catch {}
}

function renderGroup(group) {
  activeGroupId = group.id;
  loadGroupMenu(group.id);
  $("group-active").classList.remove("hidden");
  $("group-active-title").textContent = group.title;
  $("group-active-meta").textContent = `Code: ${group.id} · ${group.restaurant.name} (${group.restaurant.id}) · ${group.city} · ${group.status}`;
  const checkoutBtn = $("group-checkout-btn");
  if (checkoutBtn) {
    checkoutBtn.disabled = group.items.length === 0 || group.status !== "OPEN";
    checkoutBtn.textContent =
      group.status === "LOCKED"
        ? "Group Locked ✓"
        : "Checkout Group to My Cart →";
  }

  if (group.items.length === 0) {
    $("group-items-list").innerHTML = `<p class="tiny muted" style="margin:4px 0">No items yet. Share the link or add a dish above!</p>`;
  } else {
    $("group-items-list").innerHTML = group.items
      .map(
        (i) => `
        <div class="cart-item">
          <div>
            <strong>${escapeHtml(i.dish_name)}</strong>
            <div class="tiny muted">${escapeHtml(i.member_name)} · ${escapeHtml(i.dish_id)} × ${i.quantity}</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <span>₹${i.line_total}</span>
            <button class="link-btn group-rm-btn" data-item="${escapeHtml(i.id)}">Remove</button>
          </div>
        </div>`
      )
      .join("");

    $("group-items-list").querySelectorAll(".group-rm-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const res = await fetch(
          `/api/groups/${encodeURIComponent(group.id)}/items/${encodeURIComponent(btn.dataset.item)}`,
          { method: "DELETE" }
        );
        const data = await res.json();
        if (res.ok) renderGroup(data.group);
      });
    });
  }

  const splitRows = group.split
    .map((s) => `<div class="confirm-row"><span>${escapeHtml(s.member)} (${s.item_count} items)</span><span>₹${s.subtotal}</span></div>`)
    .join("");
  $("group-split-box").innerHTML = `
    <div class="tiny muted" style="font-weight:700;margin-bottom:4px">LIVE BILL SPLIT</div>
    ${splitRows || '<div class="tiny muted">Add items to see per-friend split.</div>'}
    <div class="confirm-row confirm-total"><span>Total (incl. delivery & tax)</span><span>₹${group.total_amount}</span></div>
  `;
}

function connectGroupStream(groupId) {
  if (groupStreamAbort) groupStreamAbort.abort();
  const controller = new AbortController();
  groupStreamAbort = controller;

  fetch(`/api/groups/${encodeURIComponent(groupId)}/stream`, {
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const chunks = buf.split("\n\n");
        buf = chunks.pop() || "";
        for (const c of chunks) {
          const line = c.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          const evt = JSON.parse(line.slice(6));
          if (evt.group) renderGroup(evt.group);
        }
      }
    })
    .catch(() => {});
}

// Auto-open group modal if friend arrived via ?group=grp_...
const urlGroup = new URLSearchParams(window.location.search).get("group");
if (urlGroup) {
  $("group-modal")?.classList.remove("hidden");
  $("group-join-input").value = urlGroup;
  fetch(`/api/groups/${encodeURIComponent(urlGroup)}`)
    .then((r) => r.json())
    .then((d) => {
      if (d.group) {
        renderGroup(d.group);
        connectGroupStream(d.group.id);
      }
    })
    .catch(() => {});
}

/* ---------------- 4. BUILT-IN /mcp PLAYGROUND ---------------- */

const TOOL_DEFAULT_ARGS = {
  search_restaurants: { city: "Bengaluru", query: "R007" },
  get_menu: { restaurant_id: "R001" },
  add_to_cart: { dish_id: "D0001", quantity: 1 },
  view_cart: {},
  preview_order: {},
  place_order: { confirmation_id: "conf_replace_me" },
  track_order: { order_id: "ord_replace_me" },
  cancel_order: { order_id: "ord_replace_me" },
};

$("mcp-open-btn")?.addEventListener("click", () => {
  $("mcp-modal").classList.remove("hidden");
});
$("mcp-close-btn")?.addEventListener("click", () => {
  $("mcp-modal").classList.add("hidden");
});
$("mcp-tool-select")?.addEventListener("change", (e) => {
  $("mcp-args-input").value = JSON.stringify(
    TOOL_DEFAULT_ARGS[e.target.value] ?? {},
    null,
    2
  );
});

async function sendMcpRpc(method, params = {}) {
  const token = getToken();
  const out = $("mcp-output");
  if (!token) {
    out.textContent = "Error: No active bearer token. Launch a demo session or log in first.";
    return;
  }
  out.textContent = `Sending ${method} to POST /mcp...`;
  try {
    const res = await fetch("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method,
        params,
      }),
    });
    const text = await res.text();
    try {
      out.textContent = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      out.textContent = text;
    }
  } catch (err) {
    out.textContent = `Request failed: ${err.message}`;
  }
}

$("mcp-list-btn")?.addEventListener("click", () => sendMcpRpc("tools/list"));
$("mcp-call-btn")?.addEventListener("click", () => {
  let args = {};
  try {
    args = JSON.parse($("mcp-args-input").value || "{}");
  } catch {
    $("mcp-output").textContent = "Invalid JSON in Arguments field.";
    return;
  }
  sendMcpRpc("tools/call", {
    name: $("mcp-tool-select").value,
    arguments: args,
  });
});
