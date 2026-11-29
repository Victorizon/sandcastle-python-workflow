/**
 * Self-contained HTML/CSS/JS renderer for the Live PM Mission Control Dashboard.
 *
 * Features:
 * - Live ACTIVE / STOPPED / DISCONNECTED liveness pill with 15s SSE heartbeat
 * - Docker Workflow Load Meter (active containers / parallel slots)
 * - Persistent Terminal Stop Banner + opt-in browser desktop notifications
 * - Weighted Pipeline Progress bar (replaces discouraging 0% ring)
 * - Hierarchical Task -> Slice -> Container/Challenge tree + Slice-grouped Executive Story
 */

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sandcastle PM Mission Control</title>
  <style>
    :root {
      --bg: #0b1020; --surface: #121930; --surface2: #192341; --border: #26345c;
      --text: #e6ecff; --muted: #8ea0c9; --accent: #60a5fa; --cyan: #22d3ee;
      --ok: #34d399; --warn: #fbbf24; --danger: #f87171; --purple: #a78bfa;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 13px; }
    .wrap { max-width: 1400px; margin: 0 auto; padding: 14px 18px 36px; }
    .mono { font-family: var(--mono); font-size: 11px; }
    .muted { color: var(--muted); }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; }
    .p-ok { background: rgba(52,211,153,.15); color: var(--ok); border: 1px solid rgba(52,211,153,.4); }
    .p-run { background: rgba(34,211,238,.15); color: var(--cyan); border: 1px solid rgba(34,211,238,.4); }
    .p-rev { background: rgba(167,139,250,.16); color: var(--purple); border: 1px solid rgba(167,139,250,.4); }
    .p-warn { background: rgba(251,191,36,.15); color: var(--warn); border: 1px solid rgba(251,191,36,.4); }
    .p-err { background: rgba(248,113,113,.16); color: var(--danger); border: 1px solid rgba(248,113,113,.4); }
    .p-muted { background: rgba(142,160,201,.12); color: var(--muted); border: 1px solid rgba(142,160,201,.28); }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.live { background: var(--ok); box-shadow: 0 0 0 0 rgba(52,211,153,.7); animation: pulse 1.8s infinite; }
    .dot.stopped { background: var(--danger); }
    .dot.done { background: var(--ok); }
    @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(52,211,153,.7); } 70% { box-shadow: 0 0 0 8px rgba(52,211,153,0); } 100% { box-shadow: 0 0 0 0 rgba(52,211,153,0); } }

    .topbar {
      background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
      padding: 12px 16px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px;
    }
    .topbar h1 { margin: 0; font-size: 16px; }
    .topbar-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .load-box { display: flex; align-items: center; gap: 8px; background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; font-size: 11px; }
    .load-track { width: 64px; height: 7px; border-radius: 999px; background: #0d1428; overflow: hidden; }
    .load-fill { height: 100%; background: var(--cyan); transition: width .25s ease; }
    .btn { background: var(--surface2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; font-size: 11px; cursor: pointer; font-weight: 600; }
    .btn:hover { border-color: var(--accent); }

    .stop-banner {
      display: none; margin-bottom: 12px; border-radius: 12px; padding: 12px 16px;
      border: 1px solid var(--warn); background: rgba(251,191,36,.1);
    }
    .stop-banner.err { border-color: var(--danger); background: rgba(248,113,113,.12); }
    .stop-banner.ok { border-color: var(--ok); background: rgba(52,211,153,.12); }
    .stop-banner.visible { display: block; }

    .hero { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 14px; }
    .hero-top { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
    .seg-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: #0d1428; gap: 2px; }
    .seg-bar > div { height: 100%; transition: width .3s ease; }
    .kpis { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 10px; font-size: 12px; }

    .grid { display: grid; grid-template-columns: 1.7fr 1fr; gap: 14px; align-items: start; }
    @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; }
    .panel-hdr { padding: 10px 14px; border-bottom: 1px solid var(--border); font-weight: 700; display: flex; justify-content: space-between; align-items: center; }

    .task-hdr { padding: 9px 14px; background: rgba(96,165,250,.07); border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    .slice { padding: 11px 14px 11px 24px; border-bottom: 1px solid rgba(38,52,92,.65); }
    .slice:last-child { border-bottom: none; }
    .slice-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .phase-dots { display: flex; gap: 4px; margin-top: 7px; max-width: 240px; }
    .phase-dot { height: 5px; flex: 1; border-radius: 3px; background: #26345c; }
    .phase-dot.done { background: var(--ok); }
    .phase-dot.now { background: var(--cyan); }
    .phase-dot.warn { background: var(--warn); }
    .phase-dot.err { background: var(--danger); }
    .gauges { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 7px; font-size: 11px; color: var(--muted); }
    .sub-rows { margin-top: 8px; margin-left: 10px; padding-left: 10px; border-left: 2px solid var(--border); display: flex; flex-direction: column; gap: 5px; }
    .sub-row { background: var(--surface2); border: 1px solid var(--border); border-radius: 7px; padding: 6px 9px; font-size: 11px; display: flex; justify-content: space-between; gap: 8px; }

    .story-group { padding: 10px 14px; border-bottom: 1px solid var(--border); }
    .story-group:last-child { border-bottom: none; }
    .story-ev { margin-top: 6px; padding-left: 9px; border-left: 2px solid var(--accent); font-size: 12px; }
    .story-ev.success { border-left-color: var(--ok); }
    .story-ev.challenge, .story-ev.warning { border-left-color: var(--warn); }
    .story-ev.error { border-left-color: var(--danger); }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <h1 id="title">Sandcastle PM Mission Control</h1>
        <div class="mono muted" id="subtitle">Connecting...</div>
      </div>
      <div class="topbar-right">
        <div class="load-box" title="Active Docker worker containers vs parallel slot cap">
          <span>Docker Load</span>
          <div class="load-track"><div class="load-fill" id="loadFill" style="width:0%"></div></div>
          <strong class="mono" id="loadText">0 / 2</strong>
        </div>
        <span class="pill p-run" id="liveBadge"><span class="dot live"></span> ACTIVE</span>
        <span class="mono muted" id="hbText">live</span>
        <button class="btn" id="notifyBtn">Enable Alerts</button>
      </div>
    </div>

    <div class="stop-banner" id="stopBanner"></div>

    <div class="hero">
      <div class="hero-top">
        <div>
          <div class="mono muted" id="cycleLabel">CYCLE 1</div>
          <div id="headline" style="font-weight:600;margin-top:2px">Initializing...</div>
        </div>
        <div style="font-size:20px;font-weight:800;color:var(--cyan)" id="pipelinePct">0% <span class="muted" style="font-size:12px;font-weight:500">through pipeline</span></div>
      </div>
      <div class="seg-bar">
        <div id="segMerged" style="width:0%;background:var(--ok)"></div>
        <div id="segActive" style="width:0%;background:var(--cyan)"></div>
        <div id="segStopped" style="width:0%;background:var(--warn)"></div>
      </div>
      <div class="kpis" id="kpis"></div>
    </div>

    <div class="grid">
      <div class="panel">
        <div class="panel-hdr">
          <span>Hierarchy: Task → Slices → Containers & Checks</span>
          <span class="mono muted" id="sliceCountLabel">0 slices</span>
        </div>
        <div id="treeBody"><div style="padding:16px" class="muted">Waiting for Planner to schedule slices...</div></div>
      </div>
      <div class="panel">
        <div class="panel-hdr">
          <span>Executive Story (Grouped by Slice)</span>
          <span class="muted" style="font-size:11px;font-weight:400">Plain English</span>
        </div>
        <div id="storyBody"><div style="padding:16px" class="muted">No events yet.</div></div>
      </div>
    </div>
  </div>

  <script>
    const esc = (s) => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
    const stageIdx = { queued: 0, implementing: 1, verifying: 2, reviewing: 3, remediating: 3, merging: 4, merged: 5, split: 1, needs_human: 3 };
    let lastState = null;
    let lastHeartbeatAt = Date.now();
    let isTerminal = false;

    const notifyBtn = document.getElementById("notifyBtn");
    notifyBtn.addEventListener("click", async () => {
      if (!("Notification" in window)) { notifyBtn.textContent = "Alerts Unsupported"; return; }
      const perm = await Notification.requestPermission();
      notifyBtn.textContent = perm === "granted" ? "Alerts ON" : "Alerts Blocked";
    });
    if ("Notification" in window && Notification.permission === "granted") notifyBtn.textContent = "Alerts ON";

    function sendBrowserAlert(title, body) {
      if ("Notification" in window && Notification.permission === "granted") {
        try { new Notification(title, { body }); } catch {}
      }
    }

    function pillClass(s) {
      if (s.stage === "merged") return "p-ok";
      if (s.stage === "needs_human") return s.stopReason === "infrastructure_error" ? "p-warn" : "p-err";
      if (s.stage === "reviewing" || s.stage === "remediating") return "p-rev";
      if (s.stage === "implementing" || s.stage === "verifying" || s.stage === "merging") return "p-run";
      return "p-muted";
    }

    function setLiveStatus(mode, detail) {
      const badge = document.getElementById("liveBadge");
      if (mode === "active") {
        badge.className = "pill p-run";
        badge.innerHTML = '<span class="dot live"></span> ACTIVE';
      } else if (mode === "complete") {
        badge.className = "pill p-ok";
        badge.innerHTML = '<span class="dot done"></span> COMPLETE';
      } else {
        badge.className = "pill p-err";
        badge.innerHTML = '<span class="dot stopped"></span> STOPPED';
      }
      if (detail) document.getElementById("hbText").textContent = detail;
    }

    function renderStopBanner(state, disconnected) {
      const el = document.getElementById("stopBanner");
      const term = state && state.terminalEvent;
      if (!term && !disconnected) { el.className = "stop-banner"; return; }
      const cls = term && term.outcome === "complete" ? "ok" : (disconnected && !term ? "err" : "");
      el.className = "stop-banner visible " + cls;
      const heading = term
        ? (term.outcome === "complete" ? "Factory Run Complete" : "Factory Run Stopped — Actionable Handoff")
        : "Factory Disconnected / Process Exited";
      const summary = term ? term.summary : (state ? state.headline : "Connection to local Factory server closed.");
      const reportLine = term && term.reportPath ? '<div class="mono" style="margin-top:4px">PM Report: ' + esc(term.reportPath) + "</div>" : "";
      el.innerHTML = "<strong>" + esc(heading) + "</strong><div style='margin-top:4px'>" + esc(summary) + "</div>" + reportLine;
    }

    function render(state) {
      lastState = state;
      const m = state.metrics;
      document.getElementById("title").textContent = state.title || "Sandcastle PM Mission Control";
      document.getElementById("subtitle").textContent = "Docker: " + state.dockerImage + " · Updated " + new Date(state.updatedAt).toLocaleTimeString();
      document.getElementById("cycleLabel").textContent = "CYCLE " + state.cycle + " / " + state.maxCycles;
      document.getElementById("headline").textContent = state.headline;

      const maxSlots = m.maxParallelSlots || 2;
      const loadPct = Math.min(100, Math.round((m.activeSlices / maxSlots) * 100));
      document.getElementById("loadFill").style.width = loadPct + "%";
      document.getElementById("loadText").textContent = m.activeSlices + " / " + maxSlots;

      if (state.terminalEvent) {
        isTerminal = true;
        setLiveStatus(state.terminalEvent.outcome === "complete" ? "complete" : "stopped", "finished");
        renderStopBanner(state, false);
      } else if (state.runStatus === "complete") {
        setLiveStatus("complete", "done");
      } else if (state.runStatus === "blocked") {
        setLiveStatus("stopped", "blocked");
      } else {
        setLiveStatus("active", "heartbeat ok");
      }

      const pPct = m.pipelineProgressPercent ?? m.progressPercent ?? 0;
      document.getElementById("pipelinePct").innerHTML = pPct + '% <span class="muted" style="font-size:12px;font-weight:500">through pipeline</span>';
      const denom = Math.max(1, m.totalSlices);
      document.getElementById("segMerged").style.width = Math.round((m.completedSlices / denom) * 100) + "%";
      document.getElementById("segActive").style.width = Math.round((m.activeSlices / denom) * 65) + "%";
      document.getElementById("segStopped").style.width = Math.round((m.escalatedSlices / denom) * 55) + "%";

      document.getElementById("kpis").innerHTML = [
        '<span><strong style="color:var(--ok)">' + m.completedSlices + "/" + m.totalSlices + "</strong> Merged</span>",
        '<span><strong style="color:var(--cyan)">' + m.activeSlices + "</strong> Active</span>",
        '<span><strong style="color:var(--warn)">' + m.escalatedSlices + "</strong> Stopped</span>",
        '<span><strong>' + m.adversarialChallengesResolved + "/" + m.adversarialChallengesRaised + "</strong> Challenges fixed</span>",
        m.latestCoveragePercent !== null ? '<span>Cov <strong>' + m.latestCoveragePercent + "%</strong></span>" : "",
        m.latestMutationScore !== null ? '<span>Mutants <strong>' + m.latestMutationScore + "%</strong></span>" : "",
      ].filter(Boolean).join("");

      document.getElementById("sliceCountLabel").textContent = state.slices.length + " slice(s)";
      const groups = new Map();
      for (const s of state.slices) {
        const key = s.id.includes("/") ? s.id.split("/")[0] : "workflow";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(s);
      }

      const treeEl = document.getElementById("treeBody");
      if (state.slices.length === 0) {
        treeEl.innerHTML = '<div style="padding:16px" class="muted">Waiting for Planner to schedule slices...</div>';
      } else {
        treeEl.innerHTML = [...groups.entries()].map(([taskKey, items]) => {
          const doneInTask = items.filter((x) => x.stage === "merged").length;
          return '<div class="task-hdr"><strong>Task: ' + esc(taskKey) + '</strong><span class="mono muted">' + doneInTask + "/" + items.length + " merged</span></div>" +
            items.map((s) => {
              const idx = stageIdx[s.stage] ?? 0;
              const dots = [0,1,2,3,4].map((i) => {
                let c = "";
                if (s.stage === "merged" || i < idx) c = "done";
                else if (i === idx) c = s.stage === "needs_human" ? (s.stopReason === "infrastructure_error" ? "warn" : "err") : "now";
                return '<div class="phase-dot ' + c + '"></div>';
              }).join("");
              const chRows = (s.challenges || []).map((ch) =>
                '<div class="sub-row"><span><strong>[' + esc(ch.source) + "]</strong> " + esc(ch.finding) + '</span><span class="mono">' + esc(ch.outcome) + "</span></div>"
              ).join("");
              const ckpt = s.savedCheckpoint ? ' <span class="mono muted">· ' + esc(s.savedCheckpoint) + "</span>" : "";
              const nextAct = s.nextAction ? '<div style="color:var(--warn);margin-top:4px;font-size:12px">→ Next: ' + esc(s.nextAction) + "</div>" : "";
              return '<div class="slice">' +
                '<div class="slice-top"><div><span class="mono muted">' + esc(s.id) + "</span> <strong>" + esc(s.title) + "</strong>" + ckpt + '</div><span class="pill ' + pillClass(s) + '">' + esc(s.stopBadge || s.stage.replace("_"," ")) + "</span></div>" +
                '<div class="phase-dots" title="Queued → Build → Verify → Review → Merged">' + dots + "</div>" +
                '<div class="muted" style="margin-top:5px">' + esc(s.pmSummary) + "</div>" + nextAct +
                '<div class="gauges"><span>Tools: ' + s.watchdog.toolCalls + "/" + s.watchdog.maxToolCalls + "</span><span>Diff: " + s.watchdog.diffLines + "/" + s.watchdog.maxDiffLines + "</span><span>Time: " + Math.round(s.watchdog.elapsedSec/60) + "m</span></div>" +
                (chRows ? '<div class="sub-rows">' + chRows + "</div>" : "") +
              "</div>";
            }).join("");
        }).join("");
      }

      const storyGroups = new Map();
      for (const ev of state.timeline) {
        const key = ev.sliceId || "Run Orchestrator";
        if (!storyGroups.has(key)) storyGroups.set(key, []);
        storyGroups.get(key).push(ev);
      }
      const storyEl = document.getElementById("storyBody");
      storyEl.innerHTML = storyGroups.size === 0
        ? '<div style="padding:16px" class="muted">No events yet.</div>'
        : [...storyGroups.entries()].map(([sid, evs]) =>
            '<div class="story-group"><strong class="mono">' + esc(sid) + "</strong>" +
            evs.slice(0, 6).map((e) =>
              '<div class="story-ev ' + esc(e.level) + '"><span class="mono muted">' + new Date(e.timestamp).toLocaleTimeString() + "</span> <strong>" + esc(e.headline) + '</strong><div class="muted">' + esc(e.detail) + "</div></div>"
            ).join("") + "</div>"
          ).join("");
    }

    const es = new EventSource("/events");
    es.onmessage = (e) => { lastHeartbeatAt = Date.now(); try { render(JSON.parse(e.data)); } catch {} };
    es.addEventListener("heartbeat", () => { lastHeartbeatAt = Date.now(); if (!isTerminal) setLiveStatus("active", "heartbeat ok"); });
    es.addEventListener("terminal", (e) => {
      isTerminal = true;
      try {
        const st = JSON.parse(e.data);
        render(st);
        sendBrowserAlert("Sandcastle Factory Stopped", st.terminalEvent?.summary || st.headline);
      } catch {}
      es.close();
    });
    es.onerror = () => {
      if (!isTerminal) {
        setLiveStatus("stopped", "disconnected");
        renderStopBanner(lastState, true);
        sendBrowserAlert("Sandcastle Factory Disconnected", lastState?.headline || "Factory server exited.");
      }
    };
    setInterval(() => {
      if (isTerminal) return;
      const ageSec = Math.round((Date.now() - lastHeartbeatAt) / 1000);
      document.getElementById("hbText").textContent = ageSec > 35 ? "stale (" + ageSec + "s)" : "live (" + ageSec + "s)";
    }, 5000);
    fetch("/api/state").then((r) => r.json()).then(render).catch(() => {});
  </script>
</body>
</html>`;
}
