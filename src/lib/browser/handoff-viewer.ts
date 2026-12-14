/** The viewer never receives the browser's DOM, cookies, storage or debugging connection. */
export function handoffViewer(): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Browser handoff · Harnery</title>
<style>
  * { box-sizing: border-box }
  [hidden] { display: none !important }
  body {
    margin: 0; background: #101920; color: #f8fbff;
    font: 16px/1.4 "Instrument Sans", system-ui, sans-serif;
    padding: max(10px, env(safe-area-inset-top)) 10px max(10px, env(safe-area-inset-bottom));
  }
  main { max-width: 540px; margin: auto }
  header, nav, form, .row { display: flex; gap: 8px; align-items: center }
  header { justify-content: space-between; margin-bottom: 6px }
  h1 { font-size: 17px; margin: 0; font-weight: 600 }
  #timer { color: #9eefd6; font-variant-numeric: tabular-nums }
  #origin { font-weight: 600; overflow-wrap: anywhere; margin: 0 0 8px }
  #status { display: flex; align-items: center; gap: 8px; color: #d5e2eb; margin: 8px 0 }
  #status::before { content: ""; width: 9px; height: 9px; border-radius: 50%; background: #f0b856; flex: none }
  #status.live::before { background: #6ce7be }
  canvas {
    display: block; background: white; border-radius: 8px; margin: auto;
    width: min(100%, 480px, max(260px, calc((100dvh - 190px) * 480 / 760)));
    height: auto; touch-action: pinch-zoom; user-select: none; cursor: pointer;
  }
  button, input {
    color: inherit; font: inherit; min-height: 44px; border: 1px solid #567183;
    border-radius: 8px; padding: 8px 12px; background: #243641;
  }
  button { cursor: pointer; font-weight: 600 }
  button:disabled { opacity: .6; cursor: wait }
  :focus-visible { outline: 3px solid #ffce79; outline-offset: 2px }
  nav button, .row button { flex: 1 }
  #finish, #reconnect { color: #0a3025; background: #82e9cb; border-color: #82e9cb }
  #keyboard { margin-top: 10px }
  label { display: block; color: #d5e2eb }
  input { min-width: 0; flex: 1; background: #14222d }
  .row { flex-wrap: wrap }
  form, .row { margin: 8px 0 }
  p { margin: 8px 0; color: #d5e2eb }
</style>
</head>
<body>
<main>
  <header><h1>Browser handoff</h1><span id="timer" role="timer"></span></header>
  <div id="origin" dir="ltr"></div>
  <canvas id="screen" width="480" height="760" tabindex="0" hidden
    aria-label="Live browser. Tap to select or swipe to scroll. Use Keyboard for text and navigation."></canvas>
  <div id="status" role="status">Connecting…</div>
  <button id="reconnect" hidden>Reconnect</button>
  <section id="controls" hidden>
    <nav aria-label="Browser controls">
      <button id="toggle" aria-controls="keyboard" aria-expanded="false">Keyboard</button>
      <button id="finish">Finish</button>
    </nav>
    <div id="keyboard" hidden>
      <label for="text">Select a field on the page, then send plain text.</label>
      <form autocomplete="off">
        <input id="text" autocapitalize="off" autocorrect="off" autocomplete="off" maxlength="256" spellcheck="false">
        <button>Send</button>
      </form>
      <div class="row"><button>Tab</button><button>Enter</button><button>Escape</button><button>Backspace</button></div>
      <div class="row">
        <button data-key="ArrowLeft" aria-label="Left arrow">←</button>
        <button data-key="ArrowUp" aria-label="Up arrow">↑</button>
        <button data-key="ArrowDown" aria-label="Down arrow">↓</button>
        <button data-key="ArrowRight" aria-label="Right arrow">→</button>
      </div>
    </div>
    <p>Do not sign in or enter passwords or codes. Finish ends your control.</p>
  </section>
</main>
<script>
(() => {
  "use strict";
  const byId = id => document.getElementById(id);
  const status = byId("status"), screen = byId("screen"), text = byId("text");
  const finish = byId("finish"), reconnect = byId("reconnect"), toggle = byId("toggle");
  const ctx = screen.getContext("2d");
  const key = "handoff:" + location.pathname;
  let token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  try {
    if (token) sessionStorage.removeItem(key);
    else token = sessionStorage.getItem(key) || "";
  } catch { /* Private browsing may disable storage. Keep the link in memory. */ }

  let socket, ready = false, expiresAt = 0, gesture, timer, timeout, nextInput;
  const queue = [];
  let lastFrame = 0, frameNumber = 0;
  function stop(message, retry = false) {
    clearTimeout(timeout);
    clearTimeout(nextInput);
    nextInput = null;
    queue.length = 0;
    ready = false;
    const current = socket;
    socket = null;
    current?.close();
    gesture = null;
    text.value = "";
    ctx.clearRect(0, 0, screen.width, screen.height);
    screen.hidden = byId("controls").hidden = true;
    byId("origin").textContent = "";
    status.className = "";
    status.textContent = message;
    reconnect.hidden = !retry;
    if (!retry) {
      clearInterval(timer);
      byId("timer").textContent = "";
      token = "";
      try { sessionStorage.removeItem(key); } catch {}
    }
  }
  function tick() {
    const seconds = Math.ceil((expiresAt - Date.now()) / 1000);
    if (seconds <= 0) return stop("This handoff expired.");
    byId("timer").textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " left";
  }
  function connect() {
    reconnect.hidden = true;
    status.textContent = "Connecting…";
    if (!/^[a-f0-9]{64}$/.test(token)) return stop("Open the complete handoff link to connect.");
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
    if (location.protocol !== "https:" && !(local && location.protocol === "http:"))
      return stop("A secure handoff link is required.");
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = socket = new WebSocket(scheme + "//" + location.host + location.pathname + "/ws");
    timeout = setTimeout(() => stop("Could not connect to the session.", true), 15000);
    ws.onclose = () => {
      if (socket === ws) stop("Connection lost.", true);
    };
    ws.onmessage = async event => {
      if (socket !== ws) return;
      if (typeof event.data !== "string") {
        if (!ready) return;
        const number = ++frameNumber;
        let bitmap;
        try { bitmap = await createImageBitmap(event.data); } catch { return; }
        if (socket === ws && ready && number > lastFrame) {
          lastFrame = number;
          ctx.drawImage(bitmap, 0, 0, screen.width, screen.height);
          screen.hidden = false;
        }
        bitmap.close();
        return;
      }
      const msg = JSON.parse(event.data);
      if (msg.type === "hello") {
        // The tunnel may accept this socket before its upstream is ready.
        ws.send(JSON.stringify({type: "claim", token}));
      } else if (msg.type === "ready") {
        clearTimeout(timeout);
        if (msg.reconnectToken) token = msg.reconnectToken;
        try { sessionStorage.setItem(key, token); } catch {}
        expiresAt = msg.expiresAt;
        screen.width = msg.width;
        screen.height = msg.height;
        byId("origin").textContent = msg.origin;
        ready = true;
        finish.disabled = false;
        byId("controls").hidden = false;
        status.textContent = "You have control.";
        status.className = "live";
        clearInterval(timer);
        timer = setInterval(tick, 1000);
        tick();
      } else if (msg.type === "error") {
        stop(msg.message || "Could not open this handoff.", msg.retryable === true);
      } else if (msg.type === "ended") {
        switch (msg.reason) {
          case "finished": stop("You returned control. You can close this tab."); break;
          case "expired": stop("This handoff expired."); break;
          case "stopped": stop("The host stopped this handoff."); break;
          default: stop("The browser session ended.");
        }
      }
    };
  }
  // Coalesce high-frequency touch input. Keep taps and text in order with scrolls.
  function drain() {
    nextInput = null;
    if (!queue.length || socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(queue.shift()));
    nextInput = setTimeout(drain, 50);
  }
  function send(message) {
    if (!ready || socket?.readyState !== WebSocket.OPEN || finish.disabled) return;
    const last = queue.at(-1);
    if (message.type === "scroll" && last?.type === "scroll") {
      last.deltaY = Math.min(1520, Math.max(-1520, last.deltaY + message.deltaY));
      if (!last.deltaY) queue.pop();
      return;
    }
    if (queue.length >= 10 && message.type !== "finish") return;
    queue.push(message);
    if (!nextInput) drain();
  }
  function point(event) {
    const rect = screen.getBoundingClientRect();
    const scale = screen.height / rect.height;
    return {
      x: Math.max(0, Math.min(screen.width - 1, Math.floor((event.clientX - rect.left) * screen.width / rect.width))),
      y: Math.max(0, Math.min(screen.height - 1, Math.floor((event.clientY - rect.top) * scale)))
    };
  }
  screen.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) { gesture = null; return; }
    screen.setPointerCapture(event.pointerId);
    gesture = {id: event.pointerId, start: point(event), scrolling: false};
  };
  screen.onpointermove = event => {
    if (gesture?.id !== event.pointerId) return;
    const p = point(event);
    const deltaY = gesture.start.y - p.y;
    if (Math.hypot(deltaY, gesture.start.x - p.x) > 7) gesture.scrolling = true;
    if (gesture.scrolling && deltaY) {
      send({type: "scroll", ...gesture.start, deltaY});
      gesture.start = p;
    }
  };
  screen.onpointercancel = () => { gesture = null; };
  screen.onpointerup = event => {
    if (gesture?.id !== event.pointerId) return;
    if (!gesture.scrolling) send({type: "tap", ...point(event)});
    gesture = null;
  };
  screen.onwheel = event => {
    if (event.ctrlKey) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? screen.height : 1;
    const deltaY = Math.max(-760, Math.min(760, Math.round(event.deltaY * unit)));
    if (deltaY) send({type: "scroll", ...point(event), deltaY});
  };
  toggle.onclick = () => {
    const panel = byId("keyboard");
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) text.value = "";
    else text.focus();
  };
  text.form.onsubmit = event => {
    event.preventDefault();
    if (text.value && !/\p{Cc}/u.test(text.value)) send({type: "text", text: text.value});
    text.value = "";
  };
  document.querySelectorAll(".row button").forEach(button => {
    button.onclick = () => send({type: "key", key: button.dataset.key || button.textContent});
  });
  finish.onclick = () => {
    send({type: "finish"});
    finish.disabled = true;
    status.textContent = "Finishing…";
    timeout = setTimeout(() => stop("Could not confirm the handoff ended.", true), 5000);
  };
  reconnect.onclick = connect;
  window.addEventListener("pagehide", () => stop("Page closed.", true));
  connect();
})();
</script>
</body>
</html>`;
}
