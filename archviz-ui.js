// ============================================================
//  ArchViz Custom UI — injected into original player.html
//  player.js runs untouched underneath, all input intact.
// ============================================================

(function() {

// ── LOW-LATENCY PLAYOUT ─────────────────────────────────────
// Symptom: a hitch/lag right at stream start, then a burst of fast
// "catching up" motion. Cause: Chrome's WebRTC jitter buffer grows to
// absorb network jitter, and jitter is worst right when the connection
// is still establishing (TURN relay handshake, DTLS, ICE). Once the
// path stabilizes, Chrome plays back the backlog faster than real-time
// to drain the oversized buffer — that's the catch-up burst. Pinning
// playoutDelayHint low keeps the buffer from ballooning in the first
// place, so there's nothing to catch up from. 0.1s is a deliberately
// modest value — low enough to avoid the growth/drain cycle, but not
// 0, so there's still some slack for real jitter on relayed/mobile
// connections. Tune down toward 0 if hitches persist and mobile
// networks prove clean enough to tolerate it; tune up if new
// micro-stutters appear on rougher connections.
(function setupLowLatencyPlayout() {
  function applyPlayoutDelayHint(pc) {
    if (!pc) return;
    pc.getReceivers().forEach(r => {
      // 2026-12-14: 40 ms, the same as avLowLatencyPlayout below. This hook runs after the track starts, so at 0.1 it
      // overrode the lower value and Chrome held ~90 ms of video (measured), which is input lag on every move.
      if (r.track && r.track.kind === 'video') {
        try { if ('jitterBufferTarget' in r) r.jitterBufferTarget = 40; } catch (e) {}
        try { if ('playoutDelayHint' in r) r.playoutDelayHint = 0.04; } catch (e) {}
      }
    });
  }
  function attachWhenReady() {
    if (!window.pixelStreaming || typeof window.pixelStreaming.addEventListener !== 'function') {
      setTimeout(attachWhenReady, 200);
      return;
    }
    window.pixelStreaming.addEventListener('videoInitialized', () => {
      const wrtc = window.pixelStreaming.webRtcController;
      const pc = wrtc && wrtc.peerConnectionController && wrtc.peerConnectionController.peerConnection;
      applyPlayoutDelayHint(pc);
    });
  }
  attachWhenReady();
})();

// ── CAMERA LOOK SENSITIVITY — dial down how fast a drag/swipe spins the
// camera. Both mouse-drag-look and touch-swipe-look funnel through the
// same 'MouseMove' handler in Epic's frontend as [coordX, coordY, deltaX,
// deltaY] - wrapping that one handler and scaling the delta fixes both at
// once, without touching Epic's bundled player.js at all. Absolute coords
// (coordX/Y) are left untouched so click/hover targeting stays accurate;
// only the look-rotation delta is scaled down.
(function setupCameraSensitivity() {
  const SENSITIVITY = 0.35; // fraction of the real movement - lower = slower turn
  function attachWhenReady() {
    if (!window.pixelStreaming || typeof window.pixelStreaming.addEventListener !== 'function') {
      setTimeout(attachWhenReady, 200);
      return;
    }
    let patched = false;
    window.pixelStreaming.addEventListener('videoInitialized', () => {
      if (patched) return;
      const wrtc = window.pixelStreaming.webRtcController;
      const handlers = wrtc && wrtc.streamMessageController && wrtc.streamMessageController.toStreamerHandlers;
      const original = handlers && handlers.get('MouseMove');
      if (!handlers || !original) return;
      handlers.set('MouseMove', data => {
        original([data[0], data[1], Math.round(data[2] * SENSITIVITY), Math.round(data[3] * SENSITIVITY)]);
      });
      patched = true;
    });
  }
  attachWhenReady();
})();

// ── SESSION PERFORMANCE MONITOR — logs real hitches/drops, not the tab's rAF rate ──
// The "FPS" pill further down measures the browser's own animation-frame cadence,
// which is a poor proxy for stream health (it reads ~60 regardless of whether a
// decoded video frame actually arrived on time). This instead reads the WebRTC
// inbound-rtp stats directly — framesDropped, freezeCount and totalFreezesDuration
// are what the browser itself considers a real hitch.
(function setupPerfMonitor() {
  const POLL_MS = 2000;
  const FPS_BAD_THRESHOLD = 45; // stream target is 60fps
  let prevReport = null;
  let sessionStartMs = null;
  window.avPerfLog = [];

  function persist(entry) {
    try {
      const key = 'avPerfLog_lastSession';
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      existing.push(entry);
      localStorage.setItem(key, JSON.stringify(existing));
    } catch (e) {}
  }

  let lastHitchSoundAt = 0;
  function bumpBadge() {
    const wrap = document.getElementById('av-hitch-wrap');
    const count = document.getElementById('av-hitch-count');
    if (!wrap || !count) return;
    count.textContent = (parseInt(count.textContent, 10) || 0) + 1;
    wrap.classList.remove('flash');
    void wrap.offsetWidth; // restart animation
    wrap.classList.add('flash');
    // Throttled — a rough patch can fire several hitches in quick succession,
    // and a sound on every single one would be exactly the kind of fatigue
    // this whole feature is supposed to avoid.
    const now = performance.now();
    if (now - lastHitchSoundAt > 8000) { avSound('hitch'); lastHitchSoundAt = now; }
  }

  function logEvent(type, detail) {
    const entry = {
      t: sessionStartMs ? Number(((Date.now() - sessionStartMs) / 1000).toFixed(1)) : 0,
      type, detail, at: new Date().toISOString()
    };
    window.avPerfLog.push(entry);
    persist(entry);
    if (type === 'freeze' || type === 'fps_drop') bumpBadge();
    console.log('[ArchViz][perf]', type, detail);
  }

  async function poll() {
    try {
      const wrtc = window.pixelStreaming && window.pixelStreaming.webRtcController;
      const pc = wrtc && wrtc.peerConnectionController && wrtc.peerConnectionController.peerConnection;
      if (!pc) return;
      const stats = await pc.getStats();
      stats.forEach(report => {
        if (report.type !== 'inbound-rtp' || report.kind !== 'video') return;
        if (prevReport) {
          const dFreeze = (report.freezeCount || 0) - (prevReport.freezeCount || 0);
          const dFreezeDur = (report.totalFreezesDuration || 0) - (prevReport.totalFreezesDuration || 0);
          const dDropped = (report.framesDropped || 0) - (prevReport.framesDropped || 0);
          const dDecoded = (report.framesDecoded || 0) - (prevReport.framesDecoded || 0);
          const dt = (report.timestamp - prevReport.timestamp) / 1000;
          const liveFps = dt > 0 ? dDecoded / dt : 0;
          if (dFreeze > 0) logEvent('freeze', { count: dFreeze, durationMs: Math.round(dFreezeDur * 1000) });
          if (dDropped > 2) logEvent('frame_drop', { dropped: dDropped });
          if (dt > 0 && liveFps < FPS_BAD_THRESHOLD) logEvent('fps_drop', { fps: Math.round(liveFps) });
        }
        prevReport = report;
      });
    } catch (e) { /* stats not ready yet */ }
  }

  function attachWhenReady() {
    if (!window.pixelStreaming || typeof window.pixelStreaming.addEventListener !== 'function') {
      setTimeout(attachWhenReady, 200);
      return;
    }
    window.pixelStreaming.addEventListener('videoInitialized', () => {
      if (sessionStartMs) return;
      sessionStartMs = Date.now();
      setInterval(poll, POLL_MS);
    });
  }
  attachWhenReady();

  // Manual export any time: run avExportPerfLog() in the browser console.
  // Also auto-exports when the session timer ends (see setupSessionTimer below).
  window.avExportPerfLog = () => {
    const blob = new Blob([JSON.stringify(window.avPerfLog, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'archviz-perf-' + Date.now() + '.json';
    a.click();
  };
})();

// ── SESSION TIMER — auto-disconnect after a fixed duration ────
(function setupSessionTimer() {
  const SESSION_LIMIT_MS = 15 * 60 * 1000; // 15 minutes
  const WARN_AT_MS = 60 * 1000;
  const CRITICAL_AT_MS = 15 * 1000;
  let startMs = null;
  let tickInterval = null;
  let ended = false;
  let warnedAtWarn = false, warnedAtCritical = false; // edge-detect so each cue fires once, not every tick

  function fmt(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function tick() {
    if (!startMs || ended) return;
    const remaining = SESSION_LIMIT_MS - (Date.now() - startMs);
    const el = document.getElementById('av-session-time');
    if (el) {
      el.textContent = fmt(remaining);
      el.classList.toggle('warn', remaining <= WARN_AT_MS && remaining > CRITICAL_AT_MS);
      el.classList.toggle('critical', remaining <= CRITICAL_AT_MS && remaining > 0);
    }
    if (remaining <= CRITICAL_AT_MS && remaining > 0 && !warnedAtCritical) { warnedAtCritical = true; avSound('critical'); }
    else if (remaining <= WARN_AT_MS && remaining > CRITICAL_AT_MS && !warnedAtWarn) { warnedAtWarn = true; avSound('warn'); }
    if (remaining <= 0) {
      showEnded();
      try { window.pixelStreaming && window.pixelStreaming.disconnect(); } catch (e) {}
    }
  }

  // Shown either when our own countdown hits zero, or when the connection
  // dies for any other reason (server-side kill from someone else's turn
  // ending, a crash, a network drop). Without this, the stream page — which
  // is served BY Wilbur and dies the moment Wilbur is killed — leaves the
  // visitor stuck looking at a dead feed with no backend left to poll and
  // no way back to the site to request another session.
  function showEnded() {
    if (ended) return;
    ended = true;
    clearInterval(tickInterval);
    avSound('sessionEnd');
    if (typeof window.avExportPerfLog === 'function') window.avExportPerfLog();
    const el = document.getElementById('av-sessionend');
    if (el) el.classList.add('active');
  }

  // Over the viewer cap (Wilbur --max_players, launcher start_wilbur.bat MAX_VIEWERS) the server answers
  // subscribeFailed: reuse the session-end card to say the demo is full instead of a black screen.
  function showFull() {
    if (ended) return;
    ended = true;
    clearInterval(tickInterval);
    const es = (navigator.language || '').toLowerCase().startsWith('es');
    const el = document.getElementById('av-sessionend');
    if (!el) return;
    const t = el.querySelector('.av-sessionend-title'), s = el.querySelector('.av-sessionend-sub'), b = el.querySelector('.av-sessionend-btn'), i = el.querySelector('i');
    if (i) i.className = 'ti ti-users';
    if (t) t.textContent = es ? 'La demo está llena' : 'The demo is full right now';
    if (s) s.textContent = es ? 'Ya hay el máximo de personas viendo la transmisión en vivo. Intenta de nuevo en unos minutos.'
                              : 'The live stream already has as many viewers as it can serve. Please try again in a few minutes.';
    if (b) { b.textContent = es ? 'Intentar de nuevo' : 'Try again'; b.setAttribute('href', location.href); }
    el.classList.add('active');
  }

  function attachWhenReady() {
    if (!window.pixelStreaming || typeof window.pixelStreaming.addEventListener !== 'function') {
      setTimeout(attachWhenReady, 200);
      return;
    }
    window.pixelStreaming.addEventListener('webRtcDisconnected', () => showEnded());
    window.pixelStreaming.addEventListener('subscribeFailed', () => showFull());
    window.pixelStreaming.addEventListener('videoInitialized', async () => {
      if (startMs) return;
      // Free-mode sessions (see launcher's session-mode toggle) have no
      // queue and no forced timeout — check before starting the countdown
      // so an open/guided session never gets cut off mid-walkthrough.
      let freeMode = false;
      try {
        const r = await fetch('https://api.g-741studio.com/api/status').then(res => res.json());
        freeMode = r.sessionMode === 'free';
      } catch (e) { /* launcher-server unreachable — default to timed, the safer assumption */ }

      if (freeMode) {
        const el = document.getElementById('av-session-time');
        if (el) { el.textContent = '∞'; el.classList.remove('warn', 'critical'); }
        return;
      }
      startMs = Date.now();
      tick();
      tickInterval = setInterval(tick, 1000);
    });
  }
  attachWhenReady();
})();

// ── ROOM — multi-viewer presence, raised hands, camera-control handoff ──
// Wilbur happily serves the same running turn to more than one connected
// viewer, but only one camera should actually be driven at a time. This
// coordinates that through launcher-server.js's public /api/room/* routes
// (reachable over the same tunnel as the lobby queue) — first joiner is
// host/seller, everyone after is a guest/buyer who can raise a hand and be
// handed the wheel, then hand it back.
(function setupRoom() {
  const API_BASE = 'https://api.g-741studio.com';
  const POLL_MS = 2000;
  const HEARTBEAT_MS = 8000;
  let myId = null;
  let state = { hostId: null, controllerId: null, count: 1, participants: [] };
  let wasInControl = null; // null = "not yet known" so the very first render never fires a transition sound

  // Fail-open: until we've actually joined a room, don't block input — that
  // way a launcher-server outage degrades to today's ungated single-viewer
  // behaviour instead of locking everyone out.
  window.avAmInControl = () => !myId || state.controllerId === myId;

  window.avNudgeNoControl = () => {
    avSound('denied');
    const btn = document.getElementById('av-raisehand-btn');
    if (!btn) return;
    btn.classList.remove('nudge');
    void btn.offsetWidth;
    btn.classList.add('nudge');
  };

  async function api(path, body) {
    try {
      const r = await fetch(API_BASE + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      return await r.json();
    } catch (e) { return { ok: false }; }
  }

  function render() {
    const countEl = document.getElementById('av-stat-viewers');
    if (countEl) countEl.textContent = state.count;

    const inControl = window.avAmInControl();
    const controller = state.participants.find(p => p.id === state.controllerId);

    if (myId && wasInControl !== null && inControl !== wasInControl) {
      avSound(inControl ? 'granted' : 'lost');
    }
    wasInControl = inControl;

    const gate = document.getElementById('av-controlgate');
    if (gate) {
      gate.classList.toggle('active', !!myId && !inControl);
      const label = document.getElementById('av-controlgate-label');
      if (label) label.textContent = (controller ? controller.name : 'Host') + ' has the camera';
    }

    const handBtn = document.getElementById('av-raisehand-btn');
    if (handBtn) {
      const me = state.participants.find(p => p.id === myId);
      handBtn.classList.toggle('active', !!(me && me.raisedHand));
      handBtn.style.display = inControl ? 'none' : 'flex';
    }

    const releaseBtn = document.getElementById('av-release-btn');
    if (releaseBtn) releaseBtn.style.display = (inControl && myId && myId !== state.hostId) ? 'flex' : 'none';

    const queueWrap = document.getElementById('av-handqueue');
    if (queueWrap) {
      const raised = state.participants.filter(p => p.raisedHand && p.id !== myId);
      if (inControl && raised.length) {
        queueWrap.innerHTML = raised.map(p =>
          `<div class="av-hq-row"><span>${p.name}</span><button onclick="avGrantControl('${p.id}')">Give control</button></div>`
        ).join('');
        queueWrap.style.display = 'block';
      } else {
        queueWrap.style.display = 'none';
      }
    }
  }

  async function poll() {
    try {
      const r = await fetch(API_BASE + '/api/room/state').then(res => res.json());
      state = r;
      render();
    } catch (e) { /* launcher-server unreachable — stay fail-open */ }
  }

  window.avToggleRaiseHand = async () => {
    const me = state.participants.find(p => p.id === myId);
    const next = !(me && me.raisedHand);
    avSound(next ? 'toggleOn' : 'toggleOff');
    await api('/api/room/raise-hand', { id: myId, raised: next });
    poll();
  };
  window.avGrantControl = async targetId => {
    await api('/api/room/grant-control', { granterId: myId, targetId });
    poll();
  };
  window.avReleaseControl = async () => {
    await api('/api/room/release-control', { id: myId });
    poll();
  };

  function attachWhenReady() {
    if (!window.pixelStreaming || typeof window.pixelStreaming.addEventListener !== 'function') {
      setTimeout(attachWhenReady, 200);
      return;
    }
    window.pixelStreaming.addEventListener('videoInitialized', async () => {
      if (myId) return;
      const joined = await api('/api/room/join', { name: 'Guest-' + Math.floor(1000 + Math.random() * 9000) });
      if (joined.ok) myId = joined.id;
      poll();
      setInterval(poll, POLL_MS);
      setInterval(() => { if (myId) api('/api/room/heartbeat', { id: myId }); }, HEARTBEAT_MS);
      window.addEventListener('beforeunload', () => {
        if (myId) navigator.sendBeacon(API_BASE + '/api/room/leave', new Blob([JSON.stringify({ id: myId })], { type: 'application/json' }));
      });
    });
  }
  attachWhenReady();
})();

// ── UI SOUND — synthesized, no audio files, deliberately quiet ───────────
// Short Web Audio tones (sine/triangle sweeps with a fast-attack/fast-decay
// envelope) rather than sample playback — keeps this dependency-free and
// gives the "console UI" character (think ship's HUD, not retro 8-bit) from
// pure synthesis. Volumes are kept low (0.03-0.05) and durations short
// (<150ms) on purpose: this has to survive a 15-minute session without
// becoming the thing the visitor remembers. Distinct sounds per action
// (rather than one blip reused everywhere) is what keeps repetition from
// reading as noise.
(function setupUISound() {
  let audioCtx = null;
  function ctx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function tone({ freq = 880, endFreq = null, duration = 0.08, type = 'sine', volume = 0.045, delay = 0 }) {
    try {
      const ac = ctx();
      const t0 = ac.currentTime + delay;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(endFreq, 1), t0 + duration);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(volume, t0 + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(gain).connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.03);
    } catch (e) { /* audio unavailable — never block the UI action over this */ }
  }

  const sounds = {
    tap:        () => tone({ freq: 1250, duration: 0.04, type: 'sine', volume: 0.03 }),
    select:     () => tone({ freq: 1500, duration: 0.035, type: 'sine', volume: 0.035 }),
    open:       () => tone({ freq: 520, endFreq: 950, duration: 0.08, type: 'sine', volume: 0.04 }),
    close:      () => tone({ freq: 900, endFreq: 420, duration: 0.07, type: 'sine', volume: 0.035 }),
    toggleOn:   () => tone({ freq: 680, endFreq: 1150, duration: 0.09, type: 'triangle', volume: 0.045 }),
    toggleOff:  () => tone({ freq: 1050, endFreq: 600, duration: 0.08, type: 'triangle', volume: 0.038 }),
    confirm:    () => { tone({ freq: 720, duration: 0.05, volume: 0.04 }); tone({ freq: 1180, duration: 0.08, volume: 0.045, delay: 0.06 }); },
    denied:     () => tone({ freq: 300, duration: 0.09, type: 'square', volume: 0.025 }),
    granted:    () => { tone({ freq: 520, duration: 0.06, volume: 0.04 }); tone({ freq: 880, duration: 0.07, volume: 0.045, delay: 0.07 }); tone({ freq: 1320, duration: 0.1, volume: 0.05, delay: 0.15 }); },
    lost:       () => { tone({ freq: 880, duration: 0.08, volume: 0.038 }); tone({ freq: 520, duration: 0.11, volume: 0.032, delay: 0.08 }); },
    warn:       () => { tone({ freq: 640, duration: 0.05, type: 'square', volume: 0.028 }); tone({ freq: 640, duration: 0.05, type: 'square', volume: 0.028, delay: 0.14 }); },
    critical:   () => { tone({ freq: 720, duration: 0.05, type: 'square', volume: 0.032 }); tone({ freq: 720, duration: 0.05, type: 'square', volume: 0.032, delay: 0.11 }); tone({ freq: 720, duration: 0.05, type: 'square', volume: 0.032, delay: 0.22 }); },
    sessionEnd: () => { tone({ freq: 900, duration: 0.09, volume: 0.045 }); tone({ freq: 650, duration: 0.09, volume: 0.04, delay: 0.1 }); tone({ freq: 400, duration: 0.14, volume: 0.035, delay: 0.2 }); },
    hitch:      () => tone({ freq: 260, duration: 0.06, type: 'sine', volume: 0.02 }),
  };

  window.avSound = name => { if (sounds[name]) sounds[name](); };
})();

// ── FONTS & ICONS ────────────────────────────────────────────
function loadStyle(href) {
  const l = document.createElement('link');
  l.rel = 'stylesheet'; l.href = href;
  document.head.appendChild(l);
}
loadStyle('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,400;1,300&family=DM+Mono:wght@300;400&display=swap');
loadStyle('https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@latest/tabler-icons.min.css');

// ── CSS ──────────────────────────────────────────────────────
const style = document.createElement('style');
style.textContent = `
:root {
  --bg: #080807;
  --surface: #0f0f0d;
  --border: rgba(255,255,255,0.06);
  --border-hover: rgba(255,255,255,0.14);
  --text: #ede9e2;
  --text-dim: rgba(237,233,226,0.4);
  --text-dimmer: rgba(237,233,226,0.2);
  --gold: #c8a96e;
  --gold-dim: rgba(200,169,110,0.12);
  --serif: 'Cormorant Garamond', Georgia, serif;
  --mono: 'DM Mono', monospace;
  --panel-w: 188px;
  --left-w: 48px;
  --top-h: 44px;
  --bottom-h: 32px;
}

/* Hide default PS UI elements */
#playerUI > *:not(#videoElementParent),
#settingsButton, #statsButton, #fullscreenButton,
#minimizeButton, #qualityControlOwnershipButton,
#uiFeatureElement, #settingsPanel, #statsPanel,
.settingsContainer, #controls, #controlsContainer {
  display: none !important;
}

/* Restyle connect/play overlays */
#connectOverlay, #playOverlay, #disconnectOverlay {
  background: rgba(8,8,7,0.92) !important;
  font-family: var(--serif) !important;
  display: flex !important;
  flex-direction: column !important;
  align-items: center !important;
  justify-content: center !important;
  gap: 20px !important;
  z-index: 50 !important;
}
#connectOverlay.hiddenState,
#playOverlay.hiddenState,
#disconnectOverlay.hiddenState { display: none !important; }

#connectOverlay::before, #playOverlay::before {
  content: 'ArchViz';
  font-family: var(--serif);
  font-size: 42px;
  font-weight: 300;
  letter-spacing: 0.25em;
  color: var(--gold);
  text-transform: uppercase;
}

#connectButton, #playButton {
  font-family: var(--mono) !important;
  font-size: 10px !important;
  letter-spacing: 0.16em !important;
  text-transform: uppercase !important;
  padding: 12px 28px !important;
  background: var(--gold-dim) !important;
  border: 0.5px solid var(--gold) !important;
  color: var(--gold) !important;
  border-radius: 2px !important;
  cursor: pointer !important;
}

/* ── SHELL ── */
.av-shell {
  position: fixed; inset: 0;
  display: grid;
  grid-template-rows: var(--top-h) 1fr var(--bottom-h);
  grid-template-columns: 1fr;
  z-index: 20;
  pointer-events: none;
  font-family: var(--mono);
}

.av-topbar {
  grid-column: 1 / -1; grid-row: 1;
  display: flex; align-items: center;
  padding: 0 16px 0 12px; gap: 18px;
  border-bottom: 0.5px solid var(--border);
  background: rgba(8,8,7,0.88);
  backdrop-filter: blur(12px);
  pointer-events: all; color: var(--text);
}
.av-logo { font-family: var(--serif); font-size: 17px; font-weight: 300; letter-spacing: 0.18em; color: var(--gold); text-transform: uppercase; }
.av-proj { font-size: 10px; color: var(--text-dim); letter-spacing: 0.1em; text-transform: uppercase; border-left: 0.5px solid var(--border); padding-left: 18px; }
.av-gap { flex: 1; }
.av-status { display: flex; align-items: center; gap: 6px; font-size: 9px; letter-spacing: 0.1em; color: var(--text-dim); text-transform: uppercase; }
.av-dot { width: 5px; height: 5px; border-radius: 50%; background: #4a9; animation: avblink 2.5s ease-in-out infinite; }
@keyframes avblink { 0%,100%{opacity:1} 50%{opacity:0.3} }
.av-modes { display: flex; gap: 2px; }
.av-mode { font-size: 9px; letter-spacing: 0.1em; text-transform: uppercase; padding: 4px 10px; border: 0.5px solid transparent; border-radius: 2px; cursor: pointer; color: var(--text-dim); background: none; font-family: var(--mono); transition: all 0.15s; }
.av-mode:hover { color: var(--text); border-color: var(--border); }
.av-mode.active { color: var(--gold); border-color: rgba(200,169,110,0.3); background: var(--gold-dim); }

/* ── BOTTOM STRIP — consolidates orbit, settings, share, cameras, rooms ── */
.av-bottombar {
  grid-column: 1 / -1; grid-row: 3;
  display: flex; align-items: center;
  padding: 0 14px; gap: 6px;
  border-top: 0.5px solid var(--border);
  background: rgba(8,8,7,0.88);
  backdrop-filter: blur(12px);
  pointer-events: all; color: var(--text);
  overflow-x: auto; scrollbar-width: none;
}
.av-bottombar::-webkit-scrollbar { display: none; }
.av-bsep { width: 0.5px; height: 22px; background: var(--border); flex-shrink: 0; margin: 0 4px; }
.av-bgap { flex: 1; min-width: 12px; }
.av-tool { width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; border-radius: 4px; cursor: pointer; color: var(--text-dimmer); font-size: 14px; border: none; background: none; transition: all 0.15s; flex-shrink: 0; }
.av-tool:hover { color: var(--text); background: rgba(255,255,255,0.05); }
.av-tool.active { color: var(--gold); }

.av-panel {
  grid-column: 3; grid-row: 2;
  border-left: 0.5px solid var(--border);
  background: rgba(8,8,7,0.88); backdrop-filter: blur(12px);
  overflow-y: auto; scrollbar-width: none; pointer-events: all; color: var(--text);
}
.av-panel::-webkit-scrollbar { display: none; }
.av-section { border-bottom: 0.5px solid var(--border); padding: 14px; }
.av-slabel { font-size: 8px; letter-spacing: 0.18em; text-transform: uppercase; color: var(--text-dimmer); margin-bottom: 12px; }

.av-tod-time { font-family: var(--serif); font-size: 13px; font-weight: 300; color: var(--gold); letter-spacing: 0.08em; text-align: center; margin-bottom: 10px; user-select: none; -webkit-user-select: none; transition: opacity 0.15s ease; }
.av-tod-time.settling { animation: av-tod-pulse 0.7s ease-in-out infinite; }
@keyframes av-tod-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }
.av-tod-track { height: 3px; background: rgba(255,255,255,0.06); border-radius: 2px; position: relative; cursor: pointer; margin-bottom: 6px; touch-action: none; }
.av-tod-fill { position: absolute; left: 0; top: 0; height: 100%; background: linear-gradient(90deg, #6b8cba 0%, #c8a96e 55%, #e07040 100%); border-radius: 2px; pointer-events: none; }
.av-tod-thumb { position: absolute; top: 50%; transform: translate(-50%,-50%); width: 11px; height: 11px; border-radius: 50%; background: var(--gold); border: 1.5px solid var(--bg); cursor: grab; }
.av-tod-labels { display: flex; justify-content: space-between; font-size: 8px; color: var(--text-dimmer); letter-spacing: 0.05em; user-select: none; -webkit-user-select: none; }

.av-mat-tabs { display: flex; gap: 3px; margin-bottom: 10px; }
.av-mat-tab { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 7px 2px; border-radius: 4px; cursor: pointer; border: 1px solid transparent; background: rgba(255,255,255,0.02); transition: all 0.15s; }
.av-mat-tab i { font-size: 14px; color: var(--text-dimmer); transition: color 0.15s; }
.av-mat-tab span { font-size: 7px; letter-spacing: 0.04em; color: var(--text-dimmer); text-transform: uppercase; text-align: center; line-height: 1.2; }
.av-mat-tab:hover { background: rgba(255,255,255,0.05); }
.av-mat-tab.active { border-color: var(--gold); background: var(--gold-dim); }
.av-mat-tab.active i, .av-mat-tab.active span { color: var(--gold); }
.av-mat-grid { grid-template-columns: 1fr 1fr; gap: 5px; }
.av-mat-palette { display: none; }
.av-mat-palette.active { display: grid; }
.av-mat { border-radius: 3px; overflow: hidden; cursor: pointer; border: 1px solid transparent; transition: border-color 0.15s; }
.av-mat.active { border-color: var(--gold); }
.av-mat:hover:not(.active) { border-color: var(--border-hover); }
.av-mat-color { height: 30px; }
.av-mat-label { font-size: 7.5px; padding: 3px 5px; letter-spacing: 0.05em; color: var(--text-dim); background: rgba(255,255,255,0.03); }

.av-info-row { display: flex; justify-content: space-between; padding: 5px 0; font-size: 9px; color: var(--text-dimmer); letter-spacing: 0.04em; border-bottom: 0.5px solid rgba(255,255,255,0.03); }
.av-info-row:last-child { border-bottom: none; }
.av-info-val { color: var(--text-dim); }

.av-stat { font-size: 9px; letter-spacing: 0.07em; color: var(--text-dimmer); text-transform: uppercase; display: flex; align-items: center; gap: 5px; white-space: nowrap; flex-shrink: 0; }
.av-stat b { color: var(--text-dim); font-weight: 400; }
.av-ssep { width: 0.5px; height: 12px; background: var(--border); flex-shrink: 0; }
.av-fps { font-size: 9px; padding: 2px 8px; border: 0.5px solid rgba(74,153,100,0.4); border-radius: 2px; color: #4a9; letter-spacing: 0.06em; flex-shrink: 0; }
.av-fps.bad { border-color: rgba(180,80,60,0.4); color: #b85c4a; }

.av-session-sep { opacity: 0.35; margin: 0 1px; }
#av-session-time { font-variant-numeric: tabular-nums; }
#av-session-time.warn { color: var(--gold); }
#av-session-time.critical { color: #c45c4a; animation: av-tod-pulse 0.6s ease-in-out infinite; }
#av-hitch-wrap i { font-size: 11px; }
#av-hitch-wrap.flash { animation: av-hitch-flash 0.6s ease-out; }
@keyframes av-hitch-flash { 0% { color: #c45c4a; } 100% { color: var(--text-dimmer); } }

/* ── CONTROL GATE — blocks native camera drag + all avCmd for non-controllers ── */
.av-controlgate {
  position: fixed;
  top: var(--top-h); left: 0; right: 0; bottom: var(--bottom-h);
  z-index: 25;
  pointer-events: none;
  display: flex; align-items: flex-end; justify-content: center;
  padding-bottom: 24px;
}
.av-controlgate.active { pointer-events: all; }
.av-controlgate-pill {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 14px;
  border-radius: 99px;
  background: rgba(8,8,7,0.85);
  border: 0.5px solid var(--border-hover);
  backdrop-filter: blur(10px);
  color: var(--text-dim);
  font-family: var(--mono);
  font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase;
  opacity: 0; transform: translateY(6px);
  transition: opacity 0.25s ease, transform 0.25s ease;
  pointer-events: all;
}
.av-controlgate.active .av-controlgate-pill { opacity: 1; transform: translateY(0); }
.av-controlgate-pill i { color: var(--text-dimmer); font-size: 13px; }
.av-controlgate-hand {
  display: flex; align-items: center; gap: 5px;
  padding: 5px 10px;
  border-radius: 99px;
  border: 0.5px solid var(--gold);
  background: var(--gold-dim);
  color: var(--gold);
  font-family: var(--mono); font-size: 9px; letter-spacing: 0.08em; text-transform: uppercase;
  cursor: pointer;
}
.av-controlgate-hand.active { background: var(--gold); color: var(--bg); }
.av-controlgate-hand.nudge { animation: av-hitch-flash 0.5s ease-out; }

/* ── SESSION ENDED — shown when the 15-min timer hits zero. Without this,
   the feed just goes dark with no way back to the site: this page is
   served by Wilbur, and Wilbur gets killed along with the session, so
   there's no live backend left for this page to poll or recover through. ── */
.av-sessionend {
  position: fixed; inset: 0; z-index: 90;
  display: none; align-items: center; justify-content: center;
  background: rgba(8,8,7,0.92);
  backdrop-filter: blur(6px);
}
.av-sessionend.active { display: flex; }
.av-sessionend-card {
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  text-align: center;
  padding: 32px 28px;
  max-width: 320px;
}
.av-sessionend-card i { font-size: 28px; color: var(--gold); margin-bottom: 4px; }
.av-sessionend-title { font-family: var(--serif); font-size: 18px; color: var(--text); }
.av-sessionend-sub { font-family: var(--mono); font-size: 11px; color: var(--text-dim); line-height: 1.5; }
.av-sessionend-btn {
  margin-top: 10px;
  padding: 10px 22px;
  border-radius: 99px;
  border: 0.5px solid var(--gold);
  background: var(--gold-dim);
  color: var(--gold);
  font-family: var(--mono); font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase;
  text-decoration: none;
  cursor: pointer;
}

/* ── HAND QUEUE — visible only to whoever currently has control ── */
.av-handqueue {
  position: fixed;
  top: calc(var(--top-h) + 10px); right: 14px;
  z-index: 26;
  width: 180px;
  background: rgba(10,10,9,0.94);
  border: 0.5px solid var(--border-hover);
  border-radius: 8px;
  backdrop-filter: blur(12px);
  overflow: hidden;
  font-family: var(--mono);
}
.av-hq-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; font-size: 10px; color: var(--text-dim); border-bottom: 0.5px solid var(--border); }
.av-hq-row:last-child { border-bottom: none; }
.av-hq-row button {
  font-family: var(--mono); font-size: 8.5px; letter-spacing: 0.06em; text-transform: uppercase;
  padding: 4px 8px; border-radius: 4px;
  border: 0.5px solid var(--gold); background: var(--gold-dim); color: var(--gold);
  cursor: pointer;
}

.av-vpinfo { position: fixed; bottom: calc(var(--bottom-h) + 14px); right: 14px; text-align: right; z-index: 21; pointer-events: none; }
.av-vpinfo span { display: block; font-size: 9px; color: var(--text-dimmer); letter-spacing: 0.06em; font-family: var(--mono); }

/* Fix black bars — use cover instead of fill for iOS compatibility */
#streamingVideo {
  object-fit: cover !important;
  -webkit-transform: translateZ(0); /* Force GPU compositing on iOS */
  transform: translateZ(0);
}

/* Joystick */
.av-joystick-wrap {
  position: fixed;
  bottom: calc(var(--bottom-h) + 24px);
  left: 24px;
  z-index: 21;
  display: none;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: all;
}
.av-joystick-wrap.visible { display: flex; }
.av-joystick {
  width: 100px; height: 100px;
  border-radius: 50%;
  background: rgba(8,8,7,0.75);
  border: 0.5px solid var(--border-hover);
  position: relative;
  cursor: pointer;
  backdrop-filter: blur(8px);
  touch-action: none;
}
.av-joystick-thumb {
  width: 36px; height: 36px;
  border-radius: 50%;
  background: rgba(200,169,110,0.3);
  border: 0.5px solid var(--gold);
  position: absolute;
  top: 50%; left: 50%;
  transform: translate(-50%, -50%);
  pointer-events: none;
  transition: transform 0.05s;
}
.av-joystick-label {
  font-size: 8px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-dimmer);
  font-family: var(--mono);
}

/* City mode ("What's nearby?") */
.av-city-wrap { position: fixed; bottom: calc(var(--bottom-h) + 132px); right: 26px; z-index: 21; display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: all; }
.av-city-btn { width: 54px; height: 54px; border-radius: 50%; background: rgba(8,8,7,0.75); border: 0.5px solid var(--gold); color: var(--gold); display: grid; place-items: center;
  font-size: 22px; cursor: pointer; backdrop-filter: blur(8px); transition: transform .12s ease, background .12s ease; position: relative; }
.av-city-btn:hover { background: rgba(200,169,110,0.16); }
.av-city-btn .av-city-tip { position: absolute; right: 64px; top: 50%; transform: translateY(-50%); white-space: nowrap; font: 11px var(--mono); letter-spacing: .06em;
  color: var(--text); background: rgba(8,8,7,0.85); border: 0.5px solid var(--border-hover); padding: 5px 9px; border-radius: 6px; opacity: 0; pointer-events: none; transition: opacity .15s; }
.av-city-btn:hover .av-city-tip, .av-city-btn:focus-visible .av-city-tip { opacity: 1; }
body.av-city .av-city-wrap, body.av-city .av-interact-wrap { display: none; }

.av-cw-loading { position: fixed; inset: 0; z-index: 400; background: #0b0d0f; opacity: 0; pointer-events: none; transition: opacity .35s ease; }
.av-cw-loading.on { opacity: 1; pointer-events: all; }
.av-cw-loading canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.av-cw-load-text { position: absolute; left: 50%; bottom: 13%; transform: translateX(-50%); font: 12px var(--mono); letter-spacing: .12em; text-transform: uppercase;
  color: var(--text); background: rgba(8,8,7,.7); padding: 8px 14px; border-radius: 99px; border: 0.5px solid var(--border-hover); white-space: nowrap; }
.av-cw-load-bar { position: absolute; left: 30%; right: 30%; bottom: calc(13% - 18px); height: 2px; background: rgba(255,255,255,.15); border-radius: 2px; overflow: hidden; }
.av-cw-load-bar i { display: block; height: 100%; width: 0; background: var(--gold); transition: width .2s linear; }

.av-city-bar { position: fixed; left: 50%; bottom: calc(var(--bottom-h) + 18px); transform: translateX(-50%); z-index: 22; display: none; gap: 8px; align-items: center;
  background: rgba(8,8,7,0.78); border: 0.5px solid var(--border-hover); border-radius: 16px; padding: 8px 10px; backdrop-filter: blur(10px); pointer-events: all; max-width: calc(100vw - 24px); overflow-x: auto; }
body.av-city .av-city-bar { display: flex; }
.av-poi-btn { display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 58px; padding: 4px 2px; background: none; border: 0; border-radius: 10px; cursor: pointer; color: var(--text-dim, #aaa); opacity: .55; transition: opacity .15s, background .15s; }
.av-poi-btn img { width: 34px; height: 34px; display: block; }
.av-poi-btn span { font: 9px var(--mono); letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
.av-poi-btn.on { opacity: 1; background: rgba(255,255,255,.08); color: var(--text); }
.av-city-sep { width: 1px; align-self: stretch; background: var(--border-hover); margin: 0 4px; }
.av-city-tool { width: 38px; height: 38px; border-radius: 50%; border: 0.5px solid var(--border-hover); background: rgba(255,255,255,.04); color: var(--text); display: grid; place-items: center; font-size: 17px; cursor: pointer; flex: 0 0 auto; }
.av-city-tool.back { width: auto; padding: 0 14px; border-radius: 99px; border-color: var(--gold); color: var(--gold); font: 11px var(--mono); letter-spacing: .06em; text-transform: uppercase; gap: 6px; display: flex; align-items: center; }
@media (max-width: 700px) { .av-poi-btn { min-width: 46px; } .av-poi-btn img { width: 28px; height: 28px; } .av-poi-btn span { display: none; } .av-city-bar { bottom: calc(var(--bottom-h) + 140px); } }

/* Interact (doors, gates, portholes): bottom-right, under the right thumb on phones */
.av-interact-wrap {
  position: fixed;
  bottom: calc(var(--bottom-h) + 30px);
  right: 26px;
  z-index: 21;
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  pointer-events: all;
}
.av-interact-btn {
  width: 66px; height: 66px; border-radius: 50%;
  background: rgba(8,8,7,0.75);
  border: 0.5px solid var(--gold);
  color: var(--gold);
  display: grid; place-items: center;
  font-size: 26px;
  cursor: pointer;
  backdrop-filter: blur(8px);
  touch-action: none;
  transition: transform 0.12s ease, background 0.12s ease;
}
.av-interact-btn:hover { background: rgba(200,169,110,0.16); }
.av-interact-btn.pressed { transform: scale(0.9); background: rgba(200,169,110,0.3); }
.av-interact-btn:focus-visible { outline: 1px solid var(--gold); outline-offset: 3px; }
.av-interact-label {
  font-size: 8px; letter-spacing: 0.1em; text-transform: uppercase;
  color: var(--text-dimmer); font-family: var(--mono);
}
@media (pointer: fine) { .av-interact-label::after { content: ' · E'; } }

/* ── FLOATING HUB + RADIAL MENU ──────────────────────────────── */
.av-hub-wrap {
  position: fixed;
  z-index: 30;
  width: 52px;
  height: 52px;
  touch-action: none;
}
.av-hub-btn {
  position: absolute;
  inset: 0;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: rgba(8,8,7,0.85);
  border: 0.5px solid var(--border-hover);
  backdrop-filter: blur(10px);
  color: var(--gold);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  cursor: grab;
  box-shadow: 0 4px 18px rgba(0,0,0,0.4);
  transition: transform 0.25s cubic-bezier(.2,.9,.3,1.3), background 0.2s;
  z-index: 2;
}
.av-hub-btn:active { cursor: grabbing; }
.av-hub-wrap.open .av-hub-btn { transform: rotate(45deg); background: rgba(200,169,110,0.18); border-color: var(--gold); }

.av-radial {
  position: absolute;
  left: 50%; top: 50%;
  width: 0; height: 0;
  pointer-events: none;
}
.av-radial-btn {
  position: absolute;
  width: 42px; height: 42px;
  border-radius: 50%;
  background: rgba(15,15,13,0.92);
  border: 0.5px solid var(--border-hover);
  backdrop-filter: blur(10px);
  color: var(--text);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 16px;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(0,0,0,0.35);
  left: 50%; top: 50%;
  transform: translate(-50%, -50%) scale(0);
  opacity: 0;
  pointer-events: none;
  transition: transform 0.3s cubic-bezier(.34,1.4,.64,1), opacity 0.25s, background 0.15s, border-color 0.15s;
}
.av-radial-btn:hover { background: var(--gold-dim); border-color: var(--gold); color: var(--gold); }

/* Open state — ring positions (4 buttons at N, E, S, W-ish spread) */
.av-hub-wrap.open .av-radial-btn {
  opacity: 1;
  pointer-events: all;
  transform: translate(-50%, -50%) translate(var(--rx), var(--ry)) scale(1);
}
/* 6 buttons evenly spaced around the ring (60° apart), radius 80px */
.av-radial-btn[data-pos="top"]         { --rx: 0px;     --ry: -80px;  transition-delay: 0ms; }
.av-radial-btn[data-pos="topright"]    { --rx: 69px;    --ry: -40px;  transition-delay: 30ms; }
.av-radial-btn[data-pos="right"]       { --rx: 69px;    --ry: 40px;   transition-delay: 60ms; }
.av-radial-btn[data-pos="bottomright"] { --rx: 0px;      --ry: 80px;  transition-delay: 90ms; }
.av-radial-btn[data-pos="bottom"]      { --rx: -69px;   --ry: 40px;   transition-delay: 120ms; }
.av-radial-btn[data-pos="joystick"]    { --rx: -69px;   --ry: -40px;  transition-delay: 150ms; }

/* Staggered closing — ease-in, accelerating, sequential per icon */
.av-hub-wrap.closing .av-radial-btn {
  transition: transform 0.32s cubic-bezier(.55,0,1,.45), opacity 0.32s cubic-bezier(.55,0,1,.45);
  transform: translate(-50%, -50%) translate(var(--rx), var(--ry)) scale(0);
  opacity: 0;
}
.av-hub-wrap.closing .av-radial-btn[data-pos="top"]         { transition-delay: 0ms; }
.av-hub-wrap.closing .av-radial-btn[data-pos="topright"]    { transition-delay: 50ms; }
.av-hub-wrap.closing .av-radial-btn[data-pos="right"]       { transition-delay: 100ms; }
.av-hub-wrap.closing .av-radial-btn[data-pos="bottomright"] { transition-delay: 150ms; }
.av-hub-wrap.closing .av-radial-btn[data-pos="bottom"]      { transition-delay: 200ms; }
.av-hub-wrap.closing .av-radial-btn[data-pos="joystick"]    { transition-delay: 250ms; }
.av-hub-wrap.closing .av-hub-btn { transition-delay: 330ms; }

/* ── FLOATING MATERIALS POPUP ─────────────────────────────────── */
.av-matpop {
  position: fixed;
  left: 50%; top: 50%;
  transform: translate(-50%, -50%) scale(0.92);
  width: 196px;
  z-index: 40;
  background: rgba(10,10,9,0.94);
  border: 0.5px solid var(--border-hover);
  border-radius: 10px;
  backdrop-filter: blur(14px);
  box-shadow: 0 12px 40px rgba(0,0,0,0.5);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s, transform 0.2s;
  overflow: hidden;
}
.av-matpop.open { opacity: 1; pointer-events: all; transform: translate(-50%, -50%) scale(1); }
.av-matpop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 10px;
  border-bottom: 0.5px solid var(--border);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
  cursor: grab;
  user-select: none;
  touch-action: none;
  background: rgba(255,255,255,0.02);
}
.av-matpop-head:active { cursor: grabbing; }
.av-matpop-close {
  width: 18px; height: 18px;
  border-radius: 4px;
  display: flex; align-items: center; justify-content: center;
  color: var(--text-dimmer);
  background: transparent;
  transition: background 0.15s, color 0.15s;
}
.av-matpop-close:hover { background: rgba(255,255,255,0.08); color: var(--text); }
.av-matpop-body { padding: 10px; }

.av-matpop .av-mat-tabs { display: flex; gap: 3px; margin-bottom: 8px; }
.av-matpop .av-mat-tab { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 6px 2px; border-radius: 4px; cursor: pointer; border: 1px solid transparent; background: rgba(255,255,255,0.02); transition: all 0.15s; }
.av-matpop .av-mat-tab i { font-size: 13px; color: var(--text-dimmer); transition: color 0.15s; }
.av-matpop .av-mat-tab span { font-size: 6.5px; letter-spacing: 0.03em; color: var(--text-dimmer); text-transform: uppercase; }
.av-matpop .av-mat-tab.active { border-color: var(--gold); background: var(--gold-dim); }
.av-matpop .av-mat-tab.active i, .av-matpop .av-mat-tab.active span { color: var(--gold); }

.av-matpop .av-mat-grid { grid-template-columns: repeat(2, 1fr); gap: 5px; }
.av-matpop .av-mat-palette { display: none; }
.av-matpop .av-mat-palette.active { display: grid; }
.av-matpop .av-mat { border-radius: 4px; overflow: hidden; cursor: pointer; border: 1px solid transparent; aspect-ratio: 1/1; position: relative; }
.av-matpop .av-mat.active { border-color: var(--gold); }
.av-matpop .av-mat:hover:not(.active) { border-color: var(--border-hover); }
.av-matpop .av-mat-color { position: absolute; inset: 0; }
.av-matpop .av-mat-label {
  position: absolute; left: 0; right: 0; bottom: 0;
  font-size: 6.5px; padding: 3px 4px;
  letter-spacing: 0.03em; color: #fff;
  background: linear-gradient(to top, rgba(0,0,0,0.7), transparent);
}

/* ── FLOATING VIEWS POPUP — draggable, like materials popup ───── */
.av-viewspop {
  position: fixed;
  left: 50%; top: 50%;
  transform: translate(-50%, -50%) scale(0.92);
  width: 220px;
  z-index: 40;
  background: rgba(10,10,9,0.94);
  border: 0.5px solid var(--border-hover);
  border-radius: 10px;
  backdrop-filter: blur(14px);
  box-shadow: 0 12px 40px rgba(0,0,0,0.5);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s, transform 0.2s;
  overflow: hidden;
}
.av-viewspop.open { opacity: 1; pointer-events: all; transform: translate(-50%, -50%) scale(1); }
.av-viewspop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 10px;
  border-bottom: 0.5px solid var(--border);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
  cursor: grab;
  user-select: none;
  touch-action: none;
  background: rgba(255,255,255,0.02);
}
.av-viewspop-head:active { cursor: grabbing; }
.av-viewspop-close {
  width: 18px; height: 18px;
  border-radius: 4px;
  display: flex; align-items: center; justify-content: center;
  color: var(--text-dimmer);
  background: transparent;
  transition: background 0.15s, color 0.15s;
}
.av-viewspop-close:hover { background: rgba(255,255,255,0.08); color: var(--text); }
.av-viewspop-body { padding: 12px; max-height: 60vh; overflow-y: auto; scrollbar-width: none; }
.av-viewspop-body::-webkit-scrollbar { display: none; }
.av-vp-label { font-size: 9px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--gold); margin: 12px 0 6px; }
.av-vp-label:first-child { margin-top: 0; }
.av-room-grid { display: flex; flex-wrap: wrap; gap: 4px; }
.av-room { font-size: 9px; letter-spacing: 0.06em; text-transform: uppercase; padding: 6px 10px; background: rgba(255,255,255,0.03); border: 0.5px solid var(--border); border-radius: 3px; cursor: pointer; color: var(--text-dim); transition: all 0.15s; white-space: nowrap; font-family: var(--mono); }
.av-room:hover { color: var(--text); border-color: var(--border-hover); }
.av-room.active { color: var(--gold); border-color: rgba(200,169,110,0.35); background: var(--gold-dim); }
.av-view-list { display: flex; flex-direction: column; gap: 3px; }
.av-view { display: flex; align-items: center; gap: 8px; padding: 7px 8px; border-radius: 3px; cursor: pointer; font-size: 10px; color: var(--text-dim); letter-spacing: 0.04em; border: 0.5px solid transparent; transition: all 0.15s; }
.av-view:hover { background: rgba(255,255,255,0.04); }
.av-view.active { color: var(--gold); background: var(--gold-dim); border-color: rgba(200,169,110,0.2); }
.av-vdot { width: 5px; height: 5px; border-radius: 50%; background: var(--text-dimmer); flex-shrink: 0; }
.av-view.active .av-vdot { background: var(--gold); }

/* ── FLOATING SUN POPUP — fixed center-bottom, not draggable ───── */
.av-sunpop {
  position: fixed;
  left: 50%;
  bottom: 90px;
  transform: translateX(-50%) translateY(12px) scale(0.94);
  width: 280px;
  z-index: 40;
  background: rgba(10,10,9,0.94);
  border: 0.5px solid var(--border-hover);
  border-radius: 10px;
  backdrop-filter: blur(14px);
  box-shadow: 0 12px 40px rgba(0,0,0,0.5);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s, transform 0.2s;
  overflow: hidden;
}
.av-sunpop.open {
  opacity: 1;
  pointer-events: all;
  transform: translateX(-50%) translateY(0) scale(1);
}
.av-sunpop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 12px;
  border-bottom: 0.5px solid var(--border);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
  user-select: none;
  background: rgba(255,255,255,0.02);
}
.av-sunpop-close {
  width: 18px; height: 18px;
  border-radius: 4px;
  display: flex; align-items: center; justify-content: center;
  color: var(--text-dimmer);
  background: transparent;
  transition: background 0.15s, color 0.15s;
}
.av-sunpop-close:hover { background: rgba(255,255,255,0.08); color: var(--text); }
.av-sunpop-body { padding: 14px 16px 16px; }

/* ── FIRST-TIME ONBOARDING ──────────────────────────────────────── */
.av-onb-pulse {
  display: none;
  position: absolute;
  inset: -8px;
  border-radius: 50%;
  pointer-events: none;
}
.av-onb-pulse::before,
.av-onb-pulse::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 1.5px solid var(--gold);
  opacity: 0;
  animation: av-onb-ring 2.2s ease-out infinite;
}
.av-onb-pulse::after { animation-delay: 1.1s; }
@keyframes av-onb-ring {
  0%   { transform: scale(0.85); opacity: 0.7; }
  70%  { opacity: 0; }
  100% { transform: scale(1.6); opacity: 0; }
}

.av-onb-tip {
  position: fixed;
  z-index: 50;
  max-width: 180px;
  background: rgba(10,10,9,0.95);
  border: 0.5px solid var(--gold-border);
  border-radius: 8px;
  padding: 10px 12px;
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--text-dim);
  opacity: 0;
  transform: translateY(6px) scale(0.96);
  transition: opacity 0.35s ease, transform 0.35s ease;
  pointer-events: none;
  box-shadow: 0 8px 28px rgba(0,0,0,0.45);
}
.av-onb-tip.visible { opacity: 1; transform: translateY(0) scale(1); pointer-events: all; }
.av-onb-tip b { color: var(--gold); font-weight: 400; display: block; margin-bottom: 3px; font-size: 11px; letter-spacing: 0.03em; }
.av-onb-tip-arrow {
  position: absolute;
  width: 8px; height: 8px;
  background: rgba(10,10,9,0.95);
  border: 0.5px solid var(--gold-border);
  transform: rotate(45deg);
}
.av-onb-tip[data-arrow="left"] .av-onb-tip-arrow { left: -4px; top: 50%; margin-top: -4px; border-right: none; border-top: none; }
.av-onb-tip[data-arrow="bottom"] .av-onb-tip-arrow { bottom: -4px; left: 50%; margin-left: -4px; border-left: none; border-top: none; }
.av-onb-tip-skip {
  display: block;
  margin-top: 8px;
  font-size: 9px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dimmer);
  cursor: pointer;
  text-align: right;
}
.av-onb-tip-skip:hover { color: var(--text-dim); }

.av-onb-dim {
  position: fixed;
  inset: 0;
  z-index: 45;
  background: rgba(0,0,0,0.35);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.3s ease;
}
.av-onb-dim.visible { opacity: 1; pointer-events: all; }
`;
document.head.appendChild(style);

// ── HTML ─────────────────────────────────────────────────────
const shell = document.createElement('div');
shell.innerHTML = `
<div class="av-shell">
  <header class="av-topbar">
    <div class="av-logo">ArchViz</div>
    <div class="av-proj">Casa Wabi · Live Preview</div>
    <div class="av-gap"></div>
    <div class="av-status"><div class="av-dot"></div><span>Live</span><span class="av-session-sep">·</span><span id="av-session-time">15:00</span></div>
  </header>

  <footer class="av-bottombar">
    <button class="av-tool active" title="Orbit"><i class="ti ti-rotate-3d"></i></button>
    <div class="av-bsep"></div>
    <button class="av-mode active" onclick="avSetMode(this)">Explore</button>
    <button class="av-mode" onclick="avSetMode(this)">Tour</button>
    <button class="av-mode" onclick="avSetMode(this)">Measure</button>
    <div class="av-bsep"></div>
    <button class="av-tool" title="Reset Camera" onclick="avCmd('cam_reset')"><i class="ti ti-home"></i></button>
    <button class="av-tool" title="Top View" onclick="avCmd('cam_top')"><i class="ti ti-box-align-top"></i></button>
    <button class="av-tool" title="Front View" onclick="avCmd('cam_front')"><i class="ti ti-square"></i></button>
    <button class="av-tool" title="Perspective" onclick="avCmd('cam_persp')"><i class="ti ti-3d-cube-sphere"></i></button>
    <div class="av-bgap"></div>
    <div class="av-stat">Room <b id="av-stat-room">Courtyard</b></div>
    <div class="av-ssep"></div>
    <div class="av-stat">View <b id="av-stat-view">Street Passage</b></div>
    <div class="av-ssep"></div>
    <div class="av-stat">Viewers <b id="av-stat-viewers">1</b></div>
    <div class="av-bsep"></div>
    <div class="av-fps" id="av-fps">— FPS</div>
    <div class="av-bsep"></div>
    <div class="av-stat" id="av-hitch-wrap" title="Stream hitches this session"><i class="ti ti-activity-heartbeat"></i><b id="av-hitch-count">0</b></div>
    <div class="av-bsep"></div>
    <button class="av-tool" id="av-release-btn" title="Hand control back to host" style="display:none" onclick="avReleaseControl()"><i class="ti ti-steering-wheel-2"></i></button>
    <button class="av-tool" title="PS Settings" onclick="avPSSettings()"><i class="ti ti-settings"></i></button>
    <button class="av-tool" title="Share" onclick="avShare(this)"><i class="ti ti-share"></i></button>
  </footer>

  <!-- LEFT PANEL — disabled for now, kept for future use
  <aside class="av-panel">
    <div class="av-section">
      <div class="av-slabel">Saved Views</div>
      <div class="av-view-list">
        <div class="av-view active" onclick="avView(this,'entry')"><div class="av-vdot"></div>Street Passage</div>
        <div class="av-view" onclick="avView(this,'courtyard')"><div class="av-vdot"></div>Café Courtyard</div>
        <div class="av-view" onclick="avView(this,'pond')"><div class="av-vdot"></div>Pond Railing</div>
        <div class="av-view" onclick="avView(this,'sculpture_hall')"><div class="av-vdot"></div>Sculpture Hall</div>
        <div class="av-view" onclick="avView(this,'overlook')"><div class="av-vdot"></div>Terrace Overlook</div>
      </div>
    </div>
    <div class="av-section">
      <div class="av-slabel">Project Info</div>
      <div class="av-info-row"><span>Area</span><span class="av-info-val">420 m²</span></div>
      <div class="av-info-row"><span>Levels</span><span class="av-info-val">2 + Roof</span></div>
      <div class="av-info-row"><span>Architect</span><span class="av-info-val">Studio N</span></div>
      <div class="av-info-row"><span>Engine</span><span class="av-info-val">UE 5.7</span></div>
    </div>
  </aside>
  -->
</div>

<!-- Floating room/camera chips — disabled, consolidated into bottom strip + Views popup
<div class="av-rooms">
  <div class="av-room active" onclick="avRoom(this,'courtyard')">Courtyard</div>
  <div class="av-room" onclick="avRoom(this,'pond')">Koi Pond</div>
  <div class="av-room" onclick="avRoom(this,'gallery')">Red Disc Gallery</div>
  <div class="av-room" onclick="avRoom(this,'top_gallery')">Top Gallery</div>
  <div class="av-room" onclick="avRoom(this,'roof_terrace')">Roof Terrace</div>
</div>

<div class="av-cams">
  <button class="av-cam" title="Reset" onclick="avCmd('cam_reset')"><i class="ti ti-home"></i></button>
  <button class="av-cam" title="Top" onclick="avCmd('cam_top')"><i class="ti ti-box-align-top"></i></button>
  <button class="av-cam" title="Front" onclick="avCmd('cam_front')"><i class="ti ti-square"></i></button>
  <button class="av-cam" title="Persp" onclick="avCmd('cam_persp')"><i class="ti ti-3d-cube-sphere"></i></button>
</div>
-->

<div class="av-vpinfo">
  <span>1920 × 1080</span>
  <span>FOV 75°</span>
</div>

<div class="av-controlgate" id="av-controlgate">
  <div class="av-controlgate-pill">
    <i class="ti ti-lock"></i>
    <span id="av-controlgate-label"></span>
    <button class="av-controlgate-hand" id="av-raisehand-btn" onclick="avToggleRaiseHand()"><i class="ti ti-hand-stop"></i> Raise Hand</button>
  </div>
</div>

<div class="av-sessionend" id="av-sessionend">
  <div class="av-sessionend-card">
    <i class="ti ti-clock-check"></i>
    <div class="av-sessionend-title">Your session has ended</div>
    <div class="av-sessionend-sub">Thanks for exploring the space — you can request another live session anytime.</div>
    <a class="av-sessionend-btn" href="https://g-741studio.com/archviz/#session">Request Another Session</a>
  </div>
</div>

<div class="av-handqueue" id="av-handqueue" style="display:none"></div>

<div class="av-hub-wrap" id="av-hub-wrap" style="right: 110px; top: 50%;">
  <div class="av-radial" id="av-radial">
    <button class="av-radial-btn av-radial-screenshot" data-pos="top" title="Screenshot" onclick="avRadialAction('screenshot')"><i class="ti ti-camera"></i></button>
    <button class="av-radial-btn av-radial-sun" data-pos="topright" title="Time of Day" onclick="avRadialAction('sun')"><i class="ti ti-sun"></i></button>
    <button class="av-radial-btn av-radial-fullscreen" data-pos="right" title="Fullscreen" onclick="avRadialAction('fullscreen')"><i class="ti ti-maximize"></i></button>
    <button class="av-radial-btn av-radial-views" data-pos="bottomright" title="Saved Views" onclick="avRadialAction('views')"><i class="ti ti-list"></i></button>
    <button class="av-radial-btn av-radial-materials" data-pos="bottom" title="Edit Materials" onclick="avRadialAction('materials')"><i class="ti ti-palette"></i></button>
    <button class="av-radial-btn av-radial-joystick" data-pos="joystick" title="Toggle Joystick" onclick="avRadialAction('joystick')"><i class="ti ti-steering-wheel"></i></button>
  </div>
  <button class="av-hub-btn" id="av-hub-btn" title="Quick Actions">
    <i class="ti ti-plus" id="av-hub-icon"></i>
  </button>
  <div class="av-onb-pulse" id="av-onb-pulse-hub"></div>
</div>

<div class="av-matpop" id="av-matpop">
  <div class="av-matpop-head" id="av-matpop-head">
    <span>Edit Materials</span>
    <button class="av-matpop-close" onclick="avCloseMatPop()"><i class="ti ti-x"></i></button>
  </div>
  <div class="av-matpop-body">
    <div class="av-mat-tabs">
      <div class="av-mat-tab active" onclick="avMatTab(this,'main_wall')" title="Main Wall">
        <i class="ti ti-cube"></i><span>Wall</span>
      </div>
      <div class="av-mat-tab" onclick="avMatTab(this,'secondary_wall')" title="Secondary Wall">
        <i class="ti ti-layout-board-split"></i><span>Accent</span>
      </div>
      <div class="av-mat-tab" onclick="avMatTab(this,'facade')" title="Facade Details">
        <i class="ti ti-building-castle"></i><span>Facade</span>
      </div>
      <div class="av-mat-tab" onclick="avMatTab(this,'glass')" title="Glass Type">
        <i class="ti ti-glass"></i><span>Glass</span>
      </div>
    </div>

    <div class="av-mat-grid av-mat-palette active" data-category="main_wall">
      <div class="av-mat active" onclick="avMat(this,'mat_main_wall_0')"><div class="av-mat-color" style="background:linear-gradient(135deg,#d8d0c4,#bfb8ac)"></div><div class="av-mat-label">Concrete</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_main_wall_1')"><div class="av-mat-color" style="background:linear-gradient(135deg,#d4c4a8,#b8a87e)"></div><div class="av-mat-label">Travertine</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_main_wall_2')"><div class="av-mat-color" style="background:linear-gradient(135deg,#4a3c2e,#3a2e22)"></div><div class="av-mat-label">Walnut</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_main_wall_3')"><div class="av-mat-color" style="background:linear-gradient(135deg,#f0ece6,#d8d2ca)"></div><div class="av-mat-label">Marble</div></div>
    </div>

    <div class="av-mat-grid av-mat-palette" data-category="secondary_wall">
      <div class="av-mat active" onclick="avMat(this,'mat_secondary_wall_0')"><div class="av-mat-color" style="background:linear-gradient(135deg,#c0c0c0,#909090)"></div><div class="av-mat-label">Steel</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_secondary_wall_1')"><div class="av-mat-color" style="background:linear-gradient(135deg,#c8a86a,#a88848)"></div><div class="av-mat-label">Oak</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_secondary_wall_2')"><div class="av-mat-color" style="background:linear-gradient(135deg,#2a2a2a,#1a1a1a)"></div><div class="av-mat-label">Black Slate</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_secondary_wall_3')"><div class="av-mat-color" style="background:linear-gradient(135deg,#e8e0d0,#d0c4ac)"></div><div class="av-mat-label">Limestone</div></div>
    </div>

    <div class="av-mat-grid av-mat-palette" data-category="facade">
      <div class="av-mat active" onclick="avMat(this,'mat_facade_0')"><div class="av-mat-color" style="background:linear-gradient(135deg,#9c9c94,#7a7a72)"></div><div class="av-mat-label">Stucco</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_facade_1')"><div class="av-mat-color" style="background:linear-gradient(135deg,#5a4a3a,#3e3226)"></div><div class="av-mat-label">Cedar</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_facade_2')"><div class="av-mat-color" style="background:linear-gradient(135deg,#b8b0a4,#988e80)"></div><div class="av-mat-label">Stone</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_facade_3')"><div class="av-mat-color" style="background:linear-gradient(135deg,#3a3a3c,#26262a)"></div><div class="av-mat-label">Anthracite</div></div>
    </div>

    <div class="av-mat-grid av-mat-palette" data-category="glass">
      <div class="av-mat active" onclick="avMat(this,'mat_glass_0')"><div class="av-mat-color" style="background:linear-gradient(135deg,rgba(200,220,230,0.4),rgba(160,180,195,0.5))"></div><div class="av-mat-label">Clear</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_glass_1')"><div class="av-mat-color" style="background:linear-gradient(135deg,rgba(90,110,125,0.7),rgba(50,65,78,0.8))"></div><div class="av-mat-label">Tinted</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_glass_2')"><div class="av-mat-color" style="background:linear-gradient(135deg,rgba(220,225,210,0.5),rgba(195,200,180,0.6))"></div><div class="av-mat-label">Frosted</div></div>
      <div class="av-mat" onclick="avMat(this,'mat_glass_3')"><div class="av-mat-color" style="background:linear-gradient(135deg,rgba(140,160,200,0.45),rgba(95,115,160,0.55))"></div><div class="av-mat-label">Low-E</div></div>
    </div>
  </div>
</div>

<div class="av-viewspop" id="av-viewspop">
  <div class="av-viewspop-head" id="av-viewspop-head">
    <span>Views &amp; Rooms</span>
    <button class="av-viewspop-close" onclick="avCloseViewsPop()"><i class="ti ti-x"></i></button>
  </div>
  <div class="av-viewspop-body">
    <div class="av-vp-label">Rooms</div>
    <div class="av-room-grid">
      <div class="av-room active" onclick="avRoom(this,'courtyard')">Courtyard</div>
      <div class="av-room" onclick="avRoom(this,'pond')">Koi Pond</div>
      <div class="av-room" onclick="avRoom(this,'gallery')">Red Disc Gallery</div>
      <div class="av-room" onclick="avRoom(this,'top_gallery')">Top Gallery</div>
      <div class="av-room" onclick="avRoom(this,'roof_terrace')">Roof Terrace</div>
    </div>
    <div class="av-vp-label">Saved Views</div>
    <div class="av-view-list">
      <div class="av-view active" onclick="avView(this,'entry')"><div class="av-vdot"></div>Street Passage</div>
      <div class="av-view" onclick="avView(this,'courtyard')"><div class="av-vdot"></div>Café Courtyard</div>
      <div class="av-view" onclick="avView(this,'pond')"><div class="av-vdot"></div>Pond Railing</div>
      <div class="av-view" onclick="avView(this,'sculpture_hall')"><div class="av-vdot"></div>Sculpture Hall</div>
      <div class="av-view" onclick="avView(this,'overlook')"><div class="av-vdot"></div>Terrace Overlook</div>
    </div>
  </div>
</div>

<div class="av-sunpop" id="av-sunpop">
  <div class="av-sunpop-head">
    <span>Time of Day</span>
    <button class="av-sunpop-close" onclick="avCloseSunPop()"><i class="ti ti-x"></i></button>
  </div>
  <div class="av-sunpop-body">
    <div class="av-tod-time" id="av-tod-time">14:00 — Afternoon</div>
    <div class="av-tod-track" id="av-tod-track">
      <div class="av-tod-fill" id="av-tod-fill" style="width:50%"></div>
      <div class="av-tod-thumb" id="av-tod-thumb" style="left:50%"></div>
    </div>
    <div class="av-tod-labels"><span>Dawn</span><span>Noon</span><span>Dusk</span><span>Night</span></div>
  </div>
</div>

<div class="av-joystick-wrap" id="av-joystick-wrap">
  <div class="av-joystick" id="av-joystick">
    <div class="av-joystick-thumb" id="av-joystick-thumb"></div>
    <div class="av-onb-pulse" id="av-onb-pulse-joystick"></div>
  </div>
  <div class="av-joystick-label">Move</div>
</div>

<div class="av-city-wrap" id="av-city-wrap">
  <button class="av-city-btn" id="av-city-btn" type="button" aria-label="What's nearby? See the neighbourhood around the building"><i class="ti ti-buildings"></i><span class="av-city-tip">What's nearby?</span></button>
  <div class="av-interact-label">Nearby</div>
</div>

<div class="av-cw-loading" id="av-cw-loading" aria-hidden="true">
  <canvas id="av-cw-zoom"></canvas>
  <div class="av-cw-load-bar"><i id="av-cw-load-bar"></i></div>
  <div class="av-cw-load-text" id="av-cw-load-msg">Loading the neighbourhood…</div>
</div>

<div class="av-city-bar" id="av-city-bar" role="toolbar" aria-label="Places nearby">
  <button class="av-poi-btn" data-cat="metro" type="button" title="Metro stations and lines"><img src="cw-icons/T_CW_POI_metro.png" alt=""><span>Metro</span></button>
  <button class="av-poi-btn" data-cat="metrobus" type="button" title="Metrobús stations and lines"><img src="cw-icons/T_CW_POI_metrobus.png" alt=""><span>Metrobús</span></button>
  <button class="av-poi-btn" data-cat="ecobici" type="button" title="Ecobici stations and bike lanes"><img src="cw-icons/T_CW_POI_ecobici.png" alt=""><span>Ecobici</span></button>
  <button class="av-poi-btn" data-cat="groceries" type="button" title="Supermarkets"><img src="cw-icons/T_CW_POI_groceries.png" alt=""><span>Groceries</span></button>
  <button class="av-poi-btn" data-cat="museums" type="button" title="Museums"><img src="cw-icons/T_CW_POI_museums.png" alt=""><span>Museums</span></button>
  <button class="av-poi-btn" data-cat="banks" type="button" title="Banks"><img src="cw-icons/T_CW_POI_banks.png" alt=""><span>Banks</span></button>
  <div class="av-city-sep"></div>
  <button class="av-city-tool" id="av-city-zoomin" type="button" title="Zoom in"><i class="ti ti-plus"></i></button>
  <button class="av-city-tool" id="av-city-zoomout" type="button" title="Zoom out"><i class="ti ti-minus"></i></button>
  <button class="av-city-tool" id="av-city-reset" type="button" title="Reset view"><i class="ti ti-focus-centered"></i></button>
  <button class="av-city-tool back" id="av-city-back" type="button" title="Back inside the building"><i class="ti ti-door-enter"></i>Inside</button>
</div>

<div class="av-interact-wrap" id="av-interact-wrap">
  <button class="av-interact-btn" id="av-interact-btn" type="button" title="Open / close the door in front of you (E)" aria-label="Interact: open or close the door in front of you"><i class="ti ti-door"></i></button>
  <div class="av-interact-label">Interact</div>
</div>

<div class="av-onb-dim" id="av-onb-dim"></div>
<div class="av-onb-tip" id="av-onb-tip-hub" data-arrow="left">
  <div class="av-onb-tip-arrow"></div>
  <b>Menú rápido</b>
  Toca este botón para acceder a cámara, materiales, sol y más.
  <span class="av-onb-tip-skip" onclick="avOnboardingSkip()">Entendido</span>
</div>
<div class="av-onb-tip" id="av-onb-tip-joystick" data-arrow="bottom">
  <div class="av-onb-tip-arrow"></div>
  <b>Muévete</b>
  Arrastra este joystick para caminar por el espacio.
  <span class="av-onb-tip-skip" onclick="avOnboardingSkip()">Entendido</span>
</div>
`;
document.body.appendChild(shell);

// ── JS ───────────────────────────────────────────────────────
window.avSetMode = el => { avSound('select'); document.querySelectorAll('.av-mode').forEach(t => t.classList.remove('active')); el.classList.add('active'); };
window.avRoom = (el, id) => { avSound('select'); document.querySelectorAll('.av-room').forEach(c => c.classList.remove('active')); el.classList.add('active'); document.getElementById('av-stat-room').textContent = el.textContent; avCmd('room_' + id); };
window.avMatTab = (el, category) => {
  avSound('tap');
  document.querySelectorAll('.av-mat-tab').forEach(t => t.classList.remove('active'));
  el.classList.add('active');
  document.querySelectorAll('.av-mat-palette').forEach(p => p.classList.remove('active'));
  const target = document.querySelector('.av-mat-palette[data-category="' + category + '"]');
  if (target) target.classList.add('active');
};
window.avMat = (el, id) => {
  avSound('select');
  const palette = el.closest('.av-mat-palette');
  (palette || document).querySelectorAll('.av-mat').forEach(s => s.classList.remove('active'));
  el.classList.add('active');
  avCmd(id);
};
window.avView = (el, id) => { avSound('select'); document.querySelectorAll('.av-view').forEach(v => v.classList.remove('active')); el.classList.add('active'); document.getElementById('av-stat-view').textContent = el.textContent.trim(); avCmd('view_' + id); };

// Time of day
// Mapped to pitch range -185 to 5 (-90 = noon at slider 0.5)
const todLabels = [
  [0,    '05:00 — Dawn'],
  [0.08, '06:00 — Sunrise'],
  [0.18, '08:00 — Morning'],
  [0.34, '10:00 — Late Morning'],
  [0.5,  '12:00 — Midday'],
  [0.63, '14:00 — Afternoon'],
  [0.74, '16:00 — Late Afternoon'],
  [0.84, '18:00 — Golden Hour'],
  [0.92, '19:30 — Dusk'],
  [0.97, '21:00 — Night'],
];
const getTodLabel = p => { let l = todLabels[0][1]; for (const [v,n] of todLabels) { if (p >= v) l = n; } return l; };
let avDragging = false;

// Throttle engine-bound tod_ sends — dragging fires 60-120+ mousemove/touchmove
// events/sec, and each one was kicking a full Lumen GI re-trace on the engine
// side. That flood, not any single relight, is what read as "lag" when moving
// the sun. The slider itself still tracks the pointer at full rate (pure local
// CSS/text update); only the actual command to the engine is capped, with the
// final value always flushed on release so the committed angle is never stale.
const TOD_SEND_INTERVAL_MS = 120;
let avTodLastSend = 0;
let avTodPendingPct = null;
let avTodSendTimer = null;

function avSendTod(pct) {
  avCmd('tod_' + pct.toFixed(3));
  avTodLastSend = performance.now();
  avShowTodSettling();
}

function avTodFlush() {
  clearTimeout(avTodSendTimer);
  avTodSendTimer = null;
  if (avTodPendingPct !== null) {
    avSendTod(avTodPendingPct);
    avTodPendingPct = null;
  }
}

// Subtle settling cue — the engine still takes a moment to reconverge Lumen GI
// after a committed light change even with the flood gone, so give the eye
// something intentional to read during that window instead of a raw stutter.
let avTodSettleTimer = null;
function avShowTodSettling() {
  const el = document.getElementById('av-tod-time');
  if (!el) return;
  el.classList.add('settling');
  clearTimeout(avTodSettleTimer);
  avTodSettleTimer = setTimeout(() => el.classList.remove('settling'), 550);
}

const applyTod = pct => {
  pct = Math.max(0, Math.min(1, pct));
  document.getElementById('av-tod-fill').style.width = document.getElementById('av-tod-thumb').style.left = (pct * 100) + '%';
  document.getElementById('av-tod-time').textContent = getTodLabel(pct);

  const now = performance.now();
  avTodPendingPct = pct;
  if (now - avTodLastSend >= TOD_SEND_INTERVAL_MS) {
    avSendTod(pct);
    avTodPendingPct = null;
  } else if (!avTodSendTimer) {
    avTodSendTimer = setTimeout(() => { avTodSendTimer = null; avTodFlush(); }, TOD_SEND_INTERVAL_MS - (now - avTodLastSend));
  }
};
const todTrack = () => document.getElementById('av-tod-track');
document.addEventListener('mouseup', () => { avDragging = false; avTodFlush(); });
document.addEventListener('touchend', () => { avDragging = false; avTodFlush(); });
document.addEventListener('mousemove', e => { if (avDragging) { const t = todTrack(); applyTod((e.clientX - t.getBoundingClientRect().left) / t.offsetWidth); }});
document.addEventListener('touchmove', e => { if (avDragging) { e.preventDefault(); const t = todTrack(); applyTod((e.touches[0].clientX - t.getBoundingClientRect().left) / t.offsetWidth); }}, {passive:false});
setTimeout(() => {
  const t = todTrack();
  if (t) {
    t.addEventListener('mousedown', e => { avDragging = true; applyTod((e.clientX - t.getBoundingClientRect().left) / t.offsetWidth); });
    // passive:false + preventDefault so iOS Safari treats this as a drag,
    // not a text-selection/highlight gesture on the track (touch-action:
    // none on .av-tod-track alone wasn't enough to stop it).
    t.addEventListener('touchstart', e => { e.preventDefault(); avDragging = true; applyTod((e.touches[0].clientX - t.getBoundingClientRect().left) / t.offsetWidth); e.stopPropagation(); }, {passive:false});
  }
}, 500);

// Utils
window.avFullscreen = () => {
  avSound((document.fullscreenElement || document.webkitFullscreenElement) ? 'toggleOff' : 'toggleOn');
  const icon = document.getElementById('av-fs-icon');
  const psBtn = document.getElementById('fullscreenButton');

  if (psBtn) {
    // Delegate to Pixel Streaming's own fullscreen button — player.js already
    // implements the correct iOS-compatible path (video.webkitEnterFullscreen
    // on iOS, requestFullscreen elsewhere) so we don't need to reinvent it.
    psBtn.click();
    if (icon) {
      const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      icon.className = isFs ? 'ti ti-maximize' : 'ti ti-minimize';
    }
    return;
  }

  // Fallback if PS button isn't present for some reason
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
    if (icon) icon.className = 'ti ti-minimize';
  } else {
    document.exitFullscreen().catch(() => {});
    if (icon) icon.className = 'ti ti-maximize';
  }
};

// iOS only allows requestFullscreen()/webkitEnterFullscreen() when called
// synchronously inside a real user gesture. The radial menu's Fullscreen
// toggle fires way too late for that — by the time anyone taps it, the
// video has already started playing inline, so on iOS it falls back to
// Safari's own native fullscreen video player (the "default" play/pause
// button visitors were seeing instead of ours). Entering fullscreen in the
// SAME tap that hits Epic's connect/play button fixes it for one-tap use.
document.addEventListener('click', e => {
  // Safari can fire click with a text node as the target; closest() only
  // exists on Element, and this listener runs on every click on the page.
  const target = e.target instanceof Element ? e.target : e.target.parentElement;
  if (!target || !target.closest('#connectButton, #playButton')) return;
  const psBtn = document.getElementById('fullscreenButton');
  if (psBtn && !(document.fullscreenElement || document.webkitFullscreenElement)) {
    psBtn.click();
  }
}, true);
window.avScreenshot = () => {
  const v = document.querySelector('video'); if (!v) return;
  avSound('confirm');
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const a = document.createElement('a'); a.href = c.toDataURL('image/png'); a.download = 'archviz-' + Date.now() + '.png'; a.click();
};
window.avShare = btn => {
  navigator.clipboard.writeText(location.href).then(() => {
    avSound('confirm');
    const orig = btn.innerHTML; btn.innerHTML = '<i class="ti ti-check"></i>'; setTimeout(() => btn.innerHTML = orig, 1500);
  });
};
window.avPSSettings = () => {
  avSound('tap');
  const btn = document.getElementById('settingsButton');
  if (btn) { btn.style.display = 'flex'; btn.click(); }
};

// ── FLOATING HUB + RADIAL MENU ───────────────────────────────
(function() {
  const hubWrap = document.getElementById('av-hub-wrap');
  const hubBtn  = document.getElementById('av-hub-btn');
  if (!hubWrap || !hubBtn) return;

  let isOpen = false;
  let closeTimer = null;

  function openMenu() {
    if (isOpen) return;
    isOpen = true;
    avSound('open');
    hubWrap.classList.remove('closing');
    hubWrap.classList.add('open');
    hubBtn.querySelector('i').className = 'ti ti-x';
  }

  function closeMenu() {
    if (!isOpen) return;
    isOpen = false;
    avSound('close');
    hubWrap.classList.remove('open');
    hubWrap.classList.add('closing');
    hubBtn.querySelector('i').className = 'ti ti-plus';
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => hubWrap.classList.remove('closing'), 600);
  }

  window.avRadialAction = (action) => {
    avSound('tap');
    closeMenu();
    setTimeout(() => {
      if (action === 'screenshot') window.avScreenshot();
      else if (action === 'fullscreen') window.avFullscreen();
      else if (action === 'materials') window.avOpenMatPop();
      else if (action === 'sun') window.avOpenSunPop();
      else if (action === 'views') window.avOpenViewsPop();
      else if (action === 'joystick') window.avToggleJoystickVisible();
    }, 80);
  };

  // ── Drag logic for the hub (tap to toggle, drag to move) ─────
  let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0, downTime = 0;
  const MOVE_THRESHOLD = 10;   // px — distance before a touch counts as a drag
  const TAP_MAX_MS = 350;      // ms — max duration for a press to still count as a tap

  function pointerDown(x, y) {
    dragging = true; moved = false; downTime = Date.now();
    const rect = hubWrap.getBoundingClientRect();
    sx = x; sy = y;
    ox = rect.left + rect.width / 2;
    oy = rect.top + rect.height / 2;
  }
  function pointerMove(x, y) {
    if (!dragging) return;
    const dx = x - sx, dy = y - sy;
    if (Math.abs(dx) > MOVE_THRESHOLD || Math.abs(dy) > MOVE_THRESHOLD) moved = true;
    if (moved) {
      if (isOpen) closeMenu();
      const nx = ox + dx, ny = oy + dy;
      const margin = 100; // hub radius (26) + ring radius (~80) + small buffer
      hubWrap.style.left = Math.max(margin, Math.min(window.innerWidth - margin, nx)) + 'px';
      hubWrap.style.top  = Math.max(margin, Math.min(window.innerHeight - margin, ny)) + 'px';
    }
  }
  function pointerUp() {
    if (!dragging) return;
    dragging = false;
    const elapsed = Date.now() - downTime;
    // Treat as a tap if it didn't move past threshold, OR was a quick press regardless of tiny jitter
    const isTap = !moved || elapsed < TAP_MAX_MS;
    if (isTap) { isOpen ? closeMenu() : openMenu(); }
  }

  hubBtn.addEventListener('mousedown', e => { e.preventDefault(); pointerDown(e.clientX, e.clientY); });
  document.addEventListener('mousemove', e => { if (dragging) pointerMove(e.clientX, e.clientY); });
  document.addEventListener('mouseup', pointerUp);

  hubBtn.addEventListener('touchstart', e => {
    e.preventDefault();
    e.stopPropagation();
    pointerDown(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: false });
  document.addEventListener('touchmove', e => {
    if (dragging) { pointerMove(e.touches[0].clientX, e.touches[0].clientY); }
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (dragging) { e.preventDefault(); pointerUp(); }
  }, { passive: false });
})();

// Re-clamp hub position on resize/rotate so the ring never clips off-screen
window.addEventListener('resize', () => {
  const wrap = document.getElementById('av-hub-wrap');
  if (!wrap || !wrap.style.left) return; // still anchored via CSS right:, nothing to clamp
  const margin = 100;
  const rect = wrap.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  wrap.style.left = Math.max(margin, Math.min(window.innerWidth - margin, cx)) + 'px';
  wrap.style.top  = Math.max(margin, Math.min(window.innerHeight - margin, cy)) + 'px';
});

// ── MATERIALS POPUP — open/close + draggable ─────────────────
(function() {
  const pop = document.getElementById('av-matpop');
  const head = document.getElementById('av-matpop-head');
  if (!pop || !head) return;

  window.avOpenMatPop = () => { avSound('open'); pop.classList.add('open'); };
  window.avCloseMatPop = () => { avSound('close'); pop.classList.remove('open'); };

  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  function down(x, y) {
    dragging = true;
    const rect = pop.getBoundingClientRect();
    sx = x; sy = y; ox = rect.left; oy = rect.top;
    pop.style.transform = 'none';
  }
  function move(x, y) {
    if (!dragging) return;
    const nx = ox + (x - sx), ny = oy + (y - sy);
    pop.style.left = nx + 'px';
    pop.style.top = ny + 'px';
  }
  function up() { dragging = false; }

  head.addEventListener('mousedown', e => { e.preventDefault(); down(e.clientX, e.clientY); });
  document.addEventListener('mousemove', e => move(e.clientX, e.clientY));
  document.addEventListener('mouseup', up);

  head.addEventListener('touchstart', e => { e.preventDefault(); down(e.touches[0].clientX, e.touches[0].clientY); }, { passive: false });
  document.addEventListener('touchmove', e => { if (dragging) { e.preventDefault(); move(e.touches[0].clientX, e.touches[0].clientY); } }, { passive: false });
  document.addEventListener('touchend', up);
})();

// ── VIEWS POPUP — open/close + draggable ──────────────────────
(function() {
  const pop = document.getElementById('av-viewspop');
  const head = document.getElementById('av-viewspop-head');
  if (!pop || !head) return;

  window.avOpenViewsPop = () => { avSound('open'); pop.classList.add('open'); };
  window.avCloseViewsPop = () => { avSound('close'); pop.classList.remove('open'); };

  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  function down(x, y) {
    dragging = true;
    const rect = pop.getBoundingClientRect();
    sx = x; sy = y; ox = rect.left; oy = rect.top;
    pop.style.transform = 'none';
  }
  function move(x, y) {
    if (!dragging) return;
    const nx = ox + (x - sx), ny = oy + (y - sy);
    pop.style.left = nx + 'px';
    pop.style.top = ny + 'px';
  }
  function up() { dragging = false; }

  head.addEventListener('mousedown', e => { e.preventDefault(); down(e.clientX, e.clientY); });
  document.addEventListener('mousemove', e => move(e.clientX, e.clientY));
  document.addEventListener('mouseup', up);

  head.addEventListener('touchstart', e => { e.preventDefault(); down(e.touches[0].clientX, e.touches[0].clientY); }, { passive: false });
  document.addEventListener('touchmove', e => { if (dragging) { e.preventDefault(); move(e.touches[0].clientX, e.touches[0].clientY); } }, { passive: false });
  document.addEventListener('touchend', up);
})();

// ── SUN (TIME OF DAY) POPUP — fixed position, not draggable ──
(function() {
  const pop = document.getElementById('av-sunpop');
  if (!pop) return;
  window.avOpenSunPop = () => { avSound('open'); pop.classList.add('open'); };
  window.avCloseSunPop = () => { avSound('close'); pop.classList.remove('open'); };
})();

// ── LOW-LATENCY PLAYOUT ─────────────────────────────────────
// Browsers hold ~80 ms of video in the jitter buffer by default. For an interactive stream that is pure input lag, so every
// incoming track asks for the smallest buffer (jitterBufferTarget, older Chrome: playoutDelayHint). The browser still grows
// it on its own if the network gets jittery. Wraps RTCPeerConnection before the player connects (on "Click to start").
(function avLowLatencyPlayout() {
  const Native = window.RTCPeerConnection;
  if (!Native || Native.__avLowLatency) return;
  const tune = (receiver) => {
    // 40 ms: low enough to feel instant, enough to ride out mobile / TURN jitter without micro-stutters
    // (EG-CONN-v1: 0 risks stutter on relayed connections, ~100 ms felt laggy; the browser still grows it on real jitter)
    try { if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 40; } catch (e) {}
    try { receiver.playoutDelayHint = 0.04; } catch (e) {}
  };
  function Wrapped(...args) {
    const pc = new Native(...args);
    pc.addEventListener('track', (e) => tune(e.receiver));
    return pc;
  }
  Wrapped.prototype = Native.prototype;
  Object.setPrototypeOf(Wrapped, Native);
  Wrapped.__avLowLatency = true;
  window.RTCPeerConnection = Wrapped;
})();

// PS data channel — send raw command string so Blueprint receives e.g. "tod_0.583" directly
window.avCmd = cmd => {
  try {
    if (window.avAmInControl && !window.avAmInControl()) { if (window.avNudgeNoControl) window.avNudgeNoControl(); return; }
    const ps = window.pixelStreaming || window.PixelStreaming;
    if (ps && ps.emitUIInteraction) ps.emitUIInteraction(cmd);
  } catch(e) { console.warn('avCmd:', cmd, e); }
};

// Auto-enable FakeMouseWithTouches after stream connects
function avEnableFakeTouch() {
  const el = document.getElementById('FakeMouseWithTouches');
  if (el && !el.querySelector('input').checked) {
    el.querySelector('input').click();
    console.log('[ArchViz] FakeMouseWithTouches enabled');
  } else if (!el) {
    setTimeout(avEnableFakeTouch, 1000);
  }
}

// Trigger after play overlay hides (stream started)
const avObserver = new MutationObserver(() => {
  const play = document.getElementById('playOverlay');
  const connect = document.getElementById('connectOverlay');
  if (play && connect) {
    if (play.classList.contains('hiddenState') && connect.classList.contains('hiddenState')) {
      setTimeout(avEnableFakeTouch, 1500);
      avObserver.disconnect();
    }
  }
});
avObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });

// ── CITY MODE ("What's nearby?") ───────────────────────────
// The build answers mode switches with Pixel Streaming responses "city_ready" / "interior_ready" (CWModeManager). While it
// switches and the map streams in, a loading layer plays the pre-rendered zoom-out (60 frames) over the video.
(function() {
  const btn = document.getElementById('av-city-btn'); if (!btn) return;
  const layer = document.getElementById('av-cw-loading'), cv = document.getElementById('av-cw-zoom'), msg = document.getElementById('av-cw-load-msg'), bar = document.getElementById('av-cw-load-bar');
  const N = 60, frames = []; let loaded = 0, busy = false, inCity = false;
  const waiters = {};
  function preload() {
    if (frames.length) return;
    for (let i = 0; i < N; i++) { const im = new Image(); im.onload = () => { loaded++; }; im.src = 'cw-zoom/f' + String(i).padStart(3, '0') + '.webp'; frames.push(im); }
  }
  btn.addEventListener('pointerenter', preload, { once: true });
  function listen() {
    const ps = window.pixelStreaming || window.PixelStreaming;
    if (!ps || !ps.addResponseEventListener || listen.done) return;
    ps.addResponseEventListener('cw-mode', (r) => { const k = String(r).replace(/"/g, '').trim(); if (waiters[k]) { waiters[k](); delete waiters[k]; } });
    listen.done = true;
  }
  const waitFor = (name, ms) => new Promise((res) => { waiters[name] = res; setTimeout(() => { if (waiters[name]) { delete waiters[name]; res(); } }, ms); });
  function draw(i) {
    const im = frames[Math.max(0, Math.min(N - 1, i))]; if (!im || !im.complete || !im.naturalWidth) return;
    const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
    const ctx = cv.getContext('2d'); const s = Math.max(cv.width / im.naturalWidth, cv.height / im.naturalHeight);
    const dw = im.naturalWidth * s, dh = im.naturalHeight * s; ctx.drawImage(im, (cv.width - dw) / 2, (cv.height - dh) / 2, dw, dh);
  }
  function play(reverse, ms) {
    return new Promise((res) => {
      const t0 = performance.now();
      (function step(now) {
        const p = Math.min(1, (now - t0) / ms); const e = p < .5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;   // ease in-out
        draw(Math.round((reverse ? 1 - e : e) * (N - 1))); bar.style.width = (p * 100).toFixed(0) + '%';
        if (p < 1) requestAnimationFrame(step); else res();
      })(t0);
    });
  }
  async function go(toCity) {
    if (busy) return; busy = true; preload(); listen();
    msg.textContent = toCity ? 'Loading the neighbourhood…' : 'Back to the building…';
    bar.style.width = '0';
    // wait (briefly) for the first frames so the layer never opens on black
    for (let i = 0; i < 20 && loaded < 12; i++) await new Promise((r) => setTimeout(r, 50));
    draw(toCity ? 0 : N - 1); layer.classList.add('on');
    await new Promise((r) => setTimeout(r, 350));
    const ready = waitFor(toCity ? 'city_ready' : 'interior_ready', 15000);
    window.avCmd(toCity ? 'mode_city' : 'mode_interior');
    await Promise.all([play(!toCity, 2800), ready]);
    inCity = toCity; document.body.classList.toggle('av-city', toCity);
    if (!toCity) document.querySelectorAll('.av-poi-btn.on').forEach((b) => b.classList.remove('on'));
    if (window.avSound) window.avSound(toCity ? 'open' : 'close');
    layer.classList.remove('on'); busy = false;
  }
  btn.addEventListener('click', () => go(true));
  document.getElementById('av-city-back').addEventListener('click', () => go(false));
  document.querySelectorAll('.av-poi-btn').forEach((b) => b.addEventListener('click', () => {
    const on = !b.classList.contains('on'); b.classList.toggle('on', on);
    if (window.avSound) window.avSound('select');
    window.avCmd('poi_' + b.dataset.cat + (on ? '_on' : '_off'));
  }));
  document.getElementById('av-city-reset').addEventListener('click', () => window.avCmd('city_reset'));
  [['av-city-zoomin', 'zoom_in'], ['av-city-zoomout', 'zoom_out']].forEach(([id, cmd]) => {
    const el = document.getElementById(id); let t = null;
    const stop = () => { clearInterval(t); t = null; };
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); window.avCmd(cmd); stop(); t = setInterval(() => window.avCmd(cmd), 140); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => el.addEventListener(ev, stop));
  });
})();

// ── INTERACT: doors, gates, portholes (CWStreamCommands 'interact', same as E in the build) ──
(function() {
  const btn = document.getElementById('av-interact-btn');
  if (!btn) return;
  let last = 0;
  const fire = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const now = Date.now(); if (now - last < 350) return; last = now;   // one toggle per tap (touch + click both fire)
    if (window.avSound) window.avSound('select');
    if (navigator.vibrate) navigator.vibrate(12);
    btn.classList.add('pressed'); setTimeout(() => btn.classList.remove('pressed'), 160);
    window.avCmd('interact');
  };
  btn.addEventListener('touchstart', fire, { passive: false });
  btn.addEventListener('click', fire);
  btn.addEventListener('mousedown', e => e.stopPropagation());       // keep the stream from grabbing the pointer
})();

// ── JOYSTICK (WASD emulation) ────────────────────────────────
window.avToggleJoystickVisible = function() {
  const wrap = document.getElementById('av-joystick-wrap');
  const visible = wrap.classList.toggle('visible');
  avSound(visible ? 'toggleOn' : 'toggleOff');
  const btn = document.querySelector('.av-radial-joystick');
  if (btn) btn.classList.toggle('active', visible);
};
window.toggleJoystick = window.avToggleJoystickVisible; // backward compat

// Auto-show joystick by default on mobile/touch devices
const avIsMobile = ('ontouchstart' in window) || navigator.maxTouchPoints > 0 || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
if (avIsMobile) {
  const wrap = document.getElementById('av-joystick-wrap');
  const btn = document.querySelector('.av-radial-joystick');
  if (wrap) wrap.classList.add('visible');
  if (btn) btn.classList.add('active');
}

(function(){
  const DEAD = 0.12, MAX = 38;
  let active = false, center = {x:0,y:0};

  // Send move command — values encoded as 0-1 (0.5 = center) to avoid negative signs
  // Blueprint remaps: value * 2 - 1 to get back to -1 to 1
  let moveInterval = null;
  let currentMove = 'move_0.500_0.500';

  function sendMove(nx, ny) {
    const ex = ((nx + 1) / 2).toFixed(3);
    const ey = ((-ny + 1) / 2).toFixed(3); // invert Y so up = forward
    currentMove = 'move_' + ex + '_' + ey;
  }

  function startMoveLoop() {
    if (moveInterval) return;
    moveInterval = setInterval(() => avCmd(currentMove), 16);
  }

  function stopMoveLoop() {
    clearInterval(moveInterval);
    moveInterval = null;
    avCmd('move_0.500_0.500');
  }

  function update(cx, cy) {
    if (!active) return;
    const dx = cx - center.x, dy = cy - center.y;
    const dist = Math.min(Math.sqrt(dx*dx+dy*dy), MAX);
    const ang = Math.atan2(dy, dx);
    const nx = Math.cos(ang)*dist/MAX;
    const ny = Math.sin(ang)*dist/MAX;
    const t = document.getElementById('av-joystick-thumb');
    if (t) t.style.transform = `translate(calc(-50% + ${Math.cos(ang)*dist}px), calc(-50% + ${Math.sin(ang)*dist}px))`;
    sendMove(Math.abs(nx) > DEAD ? nx : 0, Math.abs(ny) > DEAD ? ny : 0);
  }

  function start(cx, cy) {
    const el = document.getElementById('av-joystick');
    if (!el) return;
    const r = el.getBoundingClientRect();
    center = { x: r.left + r.width/2, y: r.top + r.height/2 };
    active = true;
    startMoveLoop();
    update(cx, cy);
  }

  function stop() {
    active = false;
    stopMoveLoop();
    const t = document.getElementById('av-joystick-thumb');
    if (t) t.style.transform = 'translate(-50%, -50%)';
  }

  document.addEventListener('mousedown',  e => { if (e.target.closest('#av-joystick')) { e.preventDefault(); start(e.clientX, e.clientY); } });
  document.addEventListener('mousemove',  e => { if (active) update(e.clientX, e.clientY); });
  document.addEventListener('mouseup',    () => { if (active) stop(); });
  document.addEventListener('touchstart', e => { if (e.target.closest('#av-joystick')) { e.preventDefault(); start(e.touches[0].clientX, e.touches[0].clientY); } }, {passive:false});
  document.addEventListener('touchmove',  e => { if (active) { e.preventDefault(); update(e.touches[0].clientX, e.touches[0].clientY); } }, {passive:false});
  document.addEventListener('touchend',   () => { if (active) stop(); });
})();

// FPS
let avLastT = 0, avFps = 0;
const countFPS = t => {
  if (avLastT) avFps = Math.round(avFps * 0.85 + (1000 / (t - avLastT)) * 0.15);
  avLastT = t;
  const pill = document.getElementById('av-fps');
  if (pill) { pill.textContent = avFps + ' FPS'; pill.className = 'av-fps' + (avFps > 0 && avFps < 30 ? ' bad' : ''); }
  requestAnimationFrame(countFPS);
};
requestAnimationFrame(countFPS);

})();

// ── FIRST-TIME ONBOARDING ────────────────────────────────────────
// Shows a brief guided tooltip pointing at the radial hub and the
// joystick on a user's very first visit. Dismissed permanently once
// they interact with either control or tap "Entendido".
(function avOnboardingInit() {
  const STORAGE_KEY = 'archviz_onboarding_seen_v1';
  const alreadySeen = (() => {
    try { return localStorage.getItem(STORAGE_KEY) === '1'; } catch(e) { return false; }
  })();
  if (alreadySeen) return;

  const dim       = document.getElementById('av-onb-dim');
  const hubWrap   = document.getElementById('av-hub-wrap');
  const hubBtn    = document.getElementById('av-hub-btn');
  const pulseHub  = document.getElementById('av-onb-pulse-hub');
  const tipHub    = document.getElementById('av-onb-tip-hub');
  const joyWrap   = document.getElementById('av-joystick-wrap');
  const pulseJoy  = document.getElementById('av-onb-pulse-joystick');
  const tipJoy    = document.getElementById('av-onb-tip-joystick');

  if (!hubWrap || !joyWrap) return;

  function positionTip(tip, targetEl, arrowSide) {
    const r = targetEl.getBoundingClientRect();
    if (arrowSide === 'left') {
      // tooltip sits to the LEFT of the target (target is on the right side of screen)
      tip.style.top = (r.top + r.height / 2 - 40) + 'px';
      tip.style.left = (r.left - tip.offsetWidth - 18) + 'px';
    } else if (arrowSide === 'bottom') {
      // tooltip sits ABOVE the target (joystick is near bottom of screen)
      tip.style.left = (r.left + r.width / 2 - tip.offsetWidth / 2) + 'px';
      tip.style.top = (r.top - tip.offsetHeight - 16) + 'px';
    }
  }

  function showStep() {
    // Only show onboarding for the joystick if it's actually visible (mobile)
    const joyVisible = joyWrap.classList.contains('visible');

    dim.classList.add('visible');
    pulseHub.style.display = 'block';
    tipHub.classList.add('visible');
    positionTip(tipHub, hubWrap, 'left');

    if (joyVisible) {
      pulseJoy.style.display = 'block';
      tipJoy.classList.add('visible');
      positionTip(tipJoy, joyWrap, 'bottom');
    }

    window.addEventListener('resize', repositionAll);
  }

  function repositionAll() {
    if (tipHub.classList.contains('visible')) positionTip(tipHub, hubWrap, 'left');
    if (tipJoy.classList.contains('visible')) positionTip(tipJoy, joyWrap, 'bottom');
  }

  function dismiss() {
    dim.classList.remove('visible');
    tipHub.classList.remove('visible');
    tipJoy.classList.remove('visible');
    pulseHub.style.display = 'none';
    pulseJoy.style.display = 'none';
    window.removeEventListener('resize', repositionAll);
    try { localStorage.setItem(STORAGE_KEY, '1'); } catch(e) {}
  }

  window.avOnboardingSkip = dismiss;

  // Dismiss automatically the moment the user interacts with either control
  hubBtn.addEventListener('click', dismiss, { once: true, capture: true });
  document.getElementById('av-joystick').addEventListener('mousedown', dismiss, { once: true, capture: true });
  document.getElementById('av-joystick').addEventListener('touchstart', dismiss, { once: true, capture: true, passive: true });
  dim.addEventListener('click', dismiss);

  // Wait for the stream to actually connect before showing onboarding —
  // no point guiding controls over a connect/play overlay.
  const waitForStream = new MutationObserver(() => {
    const play = document.getElementById('playOverlay');
    const connect = document.getElementById('connectOverlay');
    if (play && connect && play.classList.contains('hiddenState') && connect.classList.contains('hiddenState')) {
      waitForStream.disconnect();
      setTimeout(showStep, 1200);
    }
  });
  waitForStream.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
})();
