(() => {
  const $ = (id) => document.getElementById(id);
  const EFFORTS = ["none", "low", "high", "xhigh"];
  const EFFORT_NAMES = ["关闭", "低", "高", "极高"];

  const state = {
    conversations: [],
    currentConvId: null,
    messages: [],
    pendingImages: [],
    streaming: false,
    currentReqId: null,
    runningConvIds: new Set(),
    autoScroll: true,
    status: { bridge_online: false, llama_running: false },
    switchingModel: false,
    switchStartedAt: null,
    restartingModel: false,
    switchSeq: 0,
    attachAbort: null,
    ctxSize: ["32K", "64K", "128K"].includes(localStorage.getItem("lc_ctx_size")) ? localStorage.getItem("lc_ctx_size") : "32K",
    // 多模态默认关闭：开启会要求 -Vision 档位，若本机加载的是纯文本档，
    // 每次发消息都会触发一次模型切换（重载权重），默认值不该把用户推进这个坑。
    visionEnabled: localStorage.getItem("lc_vision_enabled") !== null ? localStorage.getItem("lc_vision_enabled") === "true" : false,
    selectedModel: "Kokona-Qwen4-32K-Vision",
    mode: localStorage.getItem("lc_mode") === "agent" ? "agent" : "chat",
    workspace: localStorage.getItem("lc_workspace") || "",
    projects: [],
    currentProjectId: localStorage.getItem("lc_project_id") || "",
    collapsedGroups: (() => {
      try {
        return JSON.parse(localStorage.getItem("lc_collapsed_groups") || "{}");
      } catch {
        return {};
      }
    })(),
    recentWorkspaces: (() => {
      try {
        const arr = JSON.parse(localStorage.getItem("lc_recent_workspaces") || "[]");
        return Array.isArray(arr) ? arr : [];
      } catch {
        return [];
      }
    })(),
    permMode: ["readonly", "confirm", "full"].includes(localStorage.getItem("lc_perm_mode")) ? localStorage.getItem("lc_perm_mode") : "confirm",
    // 服务端强制权限档位（config.json force_perm）。非空时浏览器端不可改。
    forcePerm: "",
    // 正在接管的 job id，用于防止每 8 秒轮询重复开接管
    _attachingJobId: null,
    temperature: parseFloat(localStorage.getItem("lc_temp") || "0.7"),
    maxTokens: parseInt(localStorage.getItem("lc_max_tokens") || "4096", 10),
    topP: parseFloat(localStorage.getItem("lc_top_p") || "0.95"),
    minP: parseFloat(localStorage.getItem("lc_min_p") || "0.05"),
    repeatPenalty: parseFloat(localStorage.getItem("lc_rep_pen") || "1.05"),
    webSearch: localStorage.getItem("lc_web_search") !== "false",
    autoExpandTools: localStorage.getItem("lc_auto_expand_tools") === "true",
    skillId: localStorage.getItem("lc_skill_id") || "",
    skillIds: (() => {
      try {
        const arr = JSON.parse(localStorage.getItem("lc_skill_ids") || "[]");
        if (Array.isArray(arr) && arr.length) return arr;
      } catch {}
      const leg = localStorage.getItem("lc_skill_id") || "";
      return leg ? [leg] : [];
    })(),
    skills: [],
    systemPrompt: localStorage.getItem("lc_sys_prompt") || "",
    reasoningIdx: parseInt(localStorage.getItem("lc_reasoning_idx") || "1", 10),
  };

  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("lc_theme", t);
    $("theme-label").textContent = t === "dark" ? "浅色模式" : "暗色模式";
  }
  applyTheme(localStorage.getItem("lc_theme") || "light");

  $("theme-btn").onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme");
    applyTheme(cur === "dark" ? "light" : "dark");
  };

  // Reusable dsh-thinking-slider / Codex magnetic snap slider
  function createSnapSlider(container, opts) {
    const { title, choices, initialIndex, onCommit } = opts;
    const count = choices.length;
    const thumbW = 30;
    let currentIdx = Math.max(0, Math.min(count - 1, initialIndex || 0));
    let draftPct = null;
    let isDragging = false;

    container.innerHTML = "";
    const pane = document.createElement("div");
    pane.className = "ths-pane";

    const head = document.createElement("div");
    head.className = "ths-head";
    const ttl = document.createElement("span");
    ttl.textContent = title;
    const badge = document.createElement("span");
    badge.className = "ths-badge";
    head.append(ttl, badge);

    const descEl = document.createElement("div");
    descEl.className = "ths-desc";

    const track = document.createElement("div");
    track.className = "ths-track";
    const fill = document.createElement("div");
    fill.className = "ths-fill";
    const dotsWrap = document.createElement("div");
    dotsWrap.className = "ths-dots";
    const dotEls = [];
    for (let i = 0; i < count; i++) {
      if (i === 0 || i === count - 1) {
        dotEls.push(null);
      } else {
        const d = document.createElement("span");
        d.className = "ths-dot";
        dotsWrap.appendChild(d);
        dotEls.push(d);
      }
    }
    const range = document.createElement("input");
    range.type = "range";
    range.className = "ths-range";
    range.min = "0";
    range.max = "100";
    range.step = "1";
    const thumb = document.createElement("div");
    thumb.className = "ths-thumb";
    thumb.setAttribute("aria-hidden", "true");
    track.append(fill, dotsWrap, range, thumb);

    const ticks = document.createElement("div");
    ticks.className = "ths-ticks";
    const tickBtns = choices.map((c, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ths-tick";
      b.textContent = c.label;
      b.onclick = (e) => {
        e.stopPropagation();
        commitIndex(i, true);
      };
      ticks.appendChild(b);
      return b;
    });

    pane.append(head, track, ticks, descEl);
    container.appendChild(pane);

    function stepPct(i) {
      return count <= 1 ? 0 : (i / (count - 1)) * 100;
    }

    function render(pct, activeIdx) {
      const w = track.clientWidth || 240;
      const travel = Math.max(0, w - thumbW);
      const offset = (pct / 100) * travel;
      const fillPct = w > 0 ? ((offset + thumbW / 2) / w) * 100 : pct;

      thumb.style.left = `${offset}px`;
      fill.style.width = `${Math.max(0, Math.min(100, fillPct))}%`;
      if (!isDragging) range.value = String(Math.round(pct));

      for (let i = 0; i < count; i++) {
        const sp = stepPct(i);
        const centerPct = w > 0 ? (((sp / 100) * travel + thumbW / 2) / w) * 100 : sp;
        if (dotEls[i]) {
          dotEls[i].style.left = `${centerPct}%`;
          dotEls[i].classList.toggle("active", i <= activeIdx);
        }
        const tb = tickBtns[i];
        tb.classList.toggle("active", i === activeIdx);
        if (i === 0) {
          tb.style.left = "0";
          tb.style.right = "";
          tb.style.transform = "";
        } else if (i === count - 1) {
          tb.style.left = "";
          tb.style.right = "0";
          tb.style.transform = "";
        } else {
          tb.style.left = `${centerPct}%`;
          tb.style.right = "";
          tb.style.transform = "translateX(-50%)";
        }
      }
      const ch = choices[activeIdx] || choices[0];
      badge.textContent = ch.label;
      descEl.textContent = ch.desc || "";
      descEl.classList.toggle("hidden", !ch.desc);
    }

    function triggerBounce() {
      thumb.classList.remove("snapped");
      void thumb.offsetWidth;
      thumb.classList.add("snapped");
    }

    function commitIndex(idx, bounce) {
      const clamped = Math.max(0, Math.min(count - 1, idx));
      const changed = clamped !== currentIdx;
      currentIdx = clamped;
      draftPct = null;
      isDragging = false;
      track.classList.remove("dragging");
      render(stepPct(currentIdx), currentIdx);
      if (bounce) triggerBounce();
      if (changed && onCommit) onCommit(currentIdx, choices[currentIdx]);
    }

    range.addEventListener("pointerdown", () => {
      isDragging = true;
      track.classList.add("dragging");
    });
    range.addEventListener("input", () => {
      const v = Number(range.value);
      draftPct = v;
      const nearest = Math.round((v / 100) * (count - 1));
      render(v, nearest);
    });
    function finishDrag() {
      if (!isDragging && draftPct === null) return;
      const v = draftPct !== null ? draftPct : Number(range.value);
      isDragging = false;
      const nearest = Math.round((v / 100) * (count - 1));
      commitIndex(nearest, true);
    }
    range.addEventListener("pointerup", finishDrag);
    range.addEventListener("pointercancel", finishDrag);
    range.addEventListener("change", finishDrag);

    render(stepPct(currentIdx), currentIdx);
    return {
      setIndex(idx) {
        currentIdx = Math.max(0, Math.min(count - 1, idx));
        draftPct = null;
        render(stepPct(currentIdx), currentIdx);
      },
      layout() {
        render(draftPct !== null ? draftPct : stepPct(currentIdx), currentIdx);
      },
    };
  }

  const EFFORT_CHOICES = [
    { label: "关闭", desc: "直接作答，不生成思考过程" },
    { label: "低", desc: "轻量思考，兼顾速度与准确度" },
    { label: "高", desc: "深度推理，适合复杂问题与工具检索" },
    { label: "极高", desc: "最大思考预算，耗时更长" },
  ];
  function getModelFromPrefs(ctx, vision) {
    return `Kokona-Qwen4-${ctx}${vision ? "-Vision" : ""}`;
  }
  state.selectedModel = getModelFromPrefs(state.ctxSize, state.visionEnabled);

  const PERM_MODES = ["readonly", "confirm", "full"];
  const PERM_CHOICES = [
    { value: "readonly", label: "只读安全", desc: "仅读工作区文件", danger: false },
    { value: "confirm", label: "工作区确认", desc: "修改/命令需确认", danger: false },
    { value: "full", label: "完全权限", desc: "免确认 · 可越界", danger: true },
  ];

  function createVerticalSnapSlider(container, opts) {
    const { title, choices, initialIndex, onCommit } = opts;
    const count = choices.length;
    let currentIdx = Math.max(0, Math.min(count - 1, initialIndex || 0));
    let draftPct = null;
    let isDragging = false;

    container.innerHTML = "";
    const pane = document.createElement("div");
    pane.className = "vths-pane";

    const head = document.createElement("div");
    head.className = "vths-head";
    const ttl = document.createElement("span");
    ttl.textContent = title;
    const curSpan = document.createElement("span");
    head.append(ttl, curSpan);

    const body = document.createElement("div");
    body.className = "vths-body";

    const rail = document.createElement("div");
    rail.className = "vths-rail";
    const track = document.createElement("div");
    track.className = "vths-track";
    const fill = document.createElement("div");
    fill.className = "vths-fill";
    track.appendChild(fill);
    const thumb = document.createElement("div");
    thumb.className = "vths-thumb";
    rail.append(track, thumb);

    const labels = document.createElement("div");
    labels.className = "vths-labels";
    const labelBtns = [];
    // Render top-to-bottom: highest index (完全权限) at top
    for (let i = count - 1; i >= 0; i--) {
      const ch = choices[i];
      const b = document.createElement("button");
      b.type = "button";
      b.className = "vths-label" + (ch.danger ? " danger-opt" : "");
      b.innerHTML = `<span>${ch.label}</span><small>${ch.desc}</small>`;
      b.onclick = () => {
        currentIdx = i;
        draftPct = null;
        render(currentIdx);
        if (onCommit) onCommit(currentIdx, choices[currentIdx]);
      };
      labels.appendChild(b);
      labelBtns[i] = b;
    }

    body.append(rail, labels);
    pane.append(head, body);
    container.appendChild(pane);

    function render(idxOrPct) {
      const pct = typeof idxOrPct === "number" && draftPct !== null ? draftPct : (currentIdx / (count - 1)) * 100;
      const clamped = Math.max(0, Math.min(100, pct));
      const nearest = Math.round((clamped / 100) * (count - 1));
      const ch = choices[nearest];
      pane.classList.toggle("is-danger", Boolean(ch && ch.danger));
      curSpan.textContent = ch ? ch.label : "";
      curSpan.style.color = ch && ch.danger ? "#dc2626" : "var(--ink-muted)";
      fill.style.height = `${clamped}%`;
      thumb.style.bottom = `${clamped}%`;
      labelBtns.forEach((btn, idx) => {
        if (btn) btn.classList.toggle("active", idx === nearest);
      });
    }

    function pctFromY(clientY) {
      const r = track.getBoundingClientRect();
      if (!r.height) return (currentIdx / (count - 1)) * 100;
      return Math.max(0, Math.min(100, ((r.bottom - clientY) / r.height) * 100));
    }

    rail.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      isDragging = true;
      rail.setPointerCapture(e.pointerId);
      draftPct = pctFromY(e.clientY);
      render(currentIdx);
    });
    rail.addEventListener("pointermove", (e) => {
      if (!isDragging) return;
      draftPct = pctFromY(e.clientY);
      render(currentIdx);
    });
    const endDrag = (e) => {
      if (!isDragging) return;
      isDragging = false;
      const pct = pctFromY(e.clientY);
      currentIdx = Math.round((pct / 100) * (count - 1));
      draftPct = null;
      render(currentIdx);
      if (onCommit) onCommit(currentIdx, choices[currentIdx]);
    };
    rail.addEventListener("pointerup", endDrag);
    rail.addEventListener("pointercancel", endDrag);

    render(currentIdx);
    return {
      setIndex(idx) {
        currentIdx = Math.max(0, Math.min(count - 1, idx));
        draftPct = null;
        render(currentIdx);
      },
    };
  }

  let permSlider = null;
  function syncPermUI() {
    const isFull = state.permMode === "full";
    const btn = $("perm-btn");
    if (btn) {
      btn.classList.toggle("perm-danger", isFull);
      const lbl = PERM_CHOICES.find((x) => x.value === state.permMode)?.label || "权限";
      btn.title = state.forcePerm
        ? `AI 权限：${lbl}（服务端已锁定，浏览器无法修改）`
        : `AI 权限：${lbl}`;
      btn.style.opacity = state.forcePerm ? "0.85" : "";
    }
    if (permSlider) permSlider.setIndex(Math.max(0, PERM_MODES.indexOf(state.permMode)));
  }

  if ($("perm-slider-slot")) {
    permSlider = createVerticalSnapSlider($("perm-slider-slot"), {
      title: "AI 权限",
      choices: PERM_CHOICES,
      initialIndex: Math.max(0, PERM_MODES.indexOf(state.permMode)),
      onCommit: (_idx, ch) => {
        // 服务端强制了权限时，忽略浏览器端切换，避免"看着能改、实际不生效"
        if (state.forcePerm) {
          showNoticeToast(`权限由服务端锁定为「${PERM_CHOICES.find((x) => x.value === state.permMode)?.label || state.permMode}」`);
          syncPermUI();
          return;
        }
        state.permMode = ch.value;
        localStorage.setItem("lc_perm_mode", state.permMode);
        syncPermUI();
      },
    });
  }
  syncPermUI();

  function syncModeUI() {
    const pill = $("mode-pill");
    if (pill) {
      if (state.mode === "agent") {
        pill.textContent = "Work";
        pill.classList.add("is-agent");
      } else {
        pill.textContent = "Chat";
        pill.classList.remove("is-agent");
      }
      pill.classList.remove("hidden");
    }
  }
  syncModeUI();

  function positionPermPopover() {
    positionAnchoredPanel($("perm-popover"), $("perm-btn"), 210);
  }
  function setPermPopover(open) {
    const pop = $("perm-popover");
    if (!pop) return;
    pop.classList.toggle("hidden", !open);
    if (open) positionPermPopover();
  }
  if ($("perm-btn") && $("perm-popover")) {
    $("perm-btn").onclick = (e) => {
      e.stopPropagation();
      setEffortMenu(false);
      setCtxPanel(false);
      setAttachPopover(false);
      setPermPopover($("perm-popover").classList.contains("hidden"));
    };
    $("perm-popover").onclick = (e) => e.stopPropagation();
  }

  let effortSlider = null;

  function syncReasoning(idx) {
    const clamped = Math.max(0, Math.min(3, idx));
    state.reasoningIdx = clamped;
    localStorage.setItem("lc_reasoning_idx", String(clamped));
    const btn = $("effort-btn");
    if (btn) {
      // 纯图标按钮：用 level-N 表达档位，关闭档额外加 off
      const level = ["off", "low", "high", "xhigh"][clamped] || "low";
      btn.classList.remove("level-off", "level-low", "level-high", "level-xhigh");
      btn.classList.add("level-" + level);
      btn.title = `思考强度：${EFFORT_NAMES[clamped] || "低"}`;
      btn.setAttribute("aria-label", btn.title);
    }
    if (effortSlider) effortSlider.setIndex(clamped);
  }

  effortSlider = createSnapSlider($("effort-slider-slot"), {
    title: "思考强度",
    choices: EFFORT_CHOICES,
    initialIndex: state.reasoningIdx,
    onCommit: (idx) => syncReasoning(idx),
  });
  syncReasoning(state.reasoningIdx);

  function positionAnchoredPanel(panel, btn, maxW) {
    if (!panel || !btn || panel.classList.contains("hidden")) return;
    const r = btn.getBoundingClientRect();
    const pw = Math.min(maxW, window.innerWidth - 24);
    const left = Math.max(12, Math.min(r.left, window.innerWidth - pw - 12));
    const bottom = Math.max(12, window.innerHeight - r.top + 8);
    panel.style.left = `${left}px`;
    panel.style.bottom = `${bottom}px`;
    panel.style.width = `${pw}px`;
  }
  function positionEffortMenu() {
    positionAnchoredPanel($("effort-menu"), $("effort-btn"), 280);
    if (effortSlider) effortSlider.layout();
  }
  function positionCtxPanel() {
    positionAnchoredPanel($("ctx-panel"), $("ctx-btn"), 296);
  }
  function positionAttachPopover() {
    positionAnchoredPanel($("attach-config-popover"), $("attach-btn"), 272);
  }
  window.addEventListener("resize", () => {
    positionEffortMenu();
    positionCtxPanel();
    positionAttachPopover();
    positionPermPopover();
  });

  function setEffortMenu(open) {
    $("effort-menu").classList.toggle("hidden", !open);
    $("effort-btn").setAttribute("aria-expanded", String(open));
    if (open) positionEffortMenu();
  }
  function setCtxPanel(open) {
    $("ctx-panel").classList.toggle("hidden", !open);
    $("ctx-btn").setAttribute("aria-expanded", String(open));
    if (open) {
      updateContextGauge();
      positionCtxPanel();
    }
  }
  function setAttachPopover(open) {
    const pop = $("attach-config-popover");
    if (!pop) return;
    pop.classList.toggle("hidden", !open);
    if (open) positionAttachPopover();
  }
  $("effort-btn").onclick = (e) => {
    e.stopPropagation();
    setCtxPanel(false);
    setAttachPopover(false);
    setEffortMenu($("effort-menu").classList.contains("hidden"));
  };
  $("effort-menu").onclick = (e) => e.stopPropagation();
  $("ctx-btn").onclick = (e) => {
    e.stopPropagation();
    setEffortMenu(false);
    setAttachPopover(false);
    setPermPopover(false);
    setCtxPanel($("ctx-panel").classList.contains("hidden"));
  };
  $("ctx-panel").onclick = (e) => e.stopPropagation();
  if ($("attach-config-popover")) {
    $("attach-config-popover").onclick = (e) => e.stopPropagation();
  }
  document.addEventListener("click", (e) => {
    if (!$("effort-wrap").contains(e.target)) setEffortMenu(false);
    if (!$("ctx-wrap").contains(e.target)) setCtxPanel(false);
    if ($("attach-wrap") && !$("attach-wrap").contains(e.target)) setAttachPopover(false);
    if ($("perm-wrap") && !$("perm-wrap").contains(e.target)) setPermPopover(false);
  });

  // 上下文档位是 2 的幂（32768/65536/131072），直接除 1000 会显示成
  // 32.8K / 65.5K / 131.1K 这种别扭数字；对整 K 的最大值改用 32K/64K/128K 口径。
  const KNOWN_BUDGETS = [32768, 65536, 131072, 262144];
  function fmtTokCount(n) {
    n = Number(n) || 0;
    if (KNOWN_BUDGETS.includes(n)) return String(n / 1024) + "K";
    if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 1 : 2).replace(/\.0+$/, "") + "K";
    return String(n);
  }

  // 上下文用量口径：
  //   当前占用 = 本轮实际输入 prompt_n（后端下发的 ctx_used 已是这个值）。
  //   cache_n 是累计 KV 缓存命中数，不是占用，多轮工具循环能累加到几十万，
  //   再加进去会让显示爆表且乱跳（实测 543375 / 1109697）。
  function computeContextUsage() {
    let latest = null;
    let sumPrompt = 0, sumPromptMs = 0, sumDecode = 0, sumDecodeMs = 0, sumCache = 0;
    for (const m of state.messages) {
      if (m.role !== "assistant" || !m.meta) continue;
      if (m.meta.prompt_n) sumPrompt += Number(m.meta.prompt_n);
      if (m.meta.prompt_ms) sumPromptMs += Number(m.meta.prompt_ms);
      if (m.meta.predicted_n) sumDecode += Number(m.meta.predicted_n);
      if (m.meta.predicted_ms) sumDecodeMs += Number(m.meta.predicted_ms);
      if (m.meta.cache_n) sumCache += Number(m.meta.cache_n);
      // 只用 prompt_n 作为上下文占用；cache_n 仅作统计展示
      const v = Number(m.meta.ctx_used || 0) || Number(m.meta.prompt_n || 0);
      if (v > 0) latest = v;
    }
    let used = latest || 0;
    let estimated = false;
    if (!used && state.messages.length) {
      const chars = state.messages.reduce((acc, m) => acc + (m.content || "").length + (m.reasoning || "").length, 0);
      used = Math.round(chars / 2.8);
      estimated = true;
    }
    return { used, estimated, sumPrompt, sumPromptMs, sumDecode, sumDecodeMs, sumCache };
  }

  // 上下文用量和实时 tks 一样，每 200ms 强制刷新，避免流式期间显示错乱/滞后。
  setInterval(() => {
    if (state.streaming || state.messages.length) updateContextGauge();
  }, 200);

  function updateContextGauge() {
    const model = state.selectedModel || "Kokona-Qwen4-32K";
    const total = model.includes("128K") ? 131072 : model.includes("64K") ? 65536 : 32768;
    const { used: rawUsed, estimated, sumPrompt, sumPromptMs, sumDecode, sumDecodeMs, sumCache } = computeContextUsage();

    const used = Math.min(total, Math.max(0, Math.round(rawUsed)));
    const pct = Math.min(100, Math.round((used / total) * 1000) / 10);
    const rem = Math.max(0, total - used);
    const level = pct >= 95 ? "level-crit" : pct >= 80 ? "level-warn" : "level-ok";

    const arc = $("ctx-ring-arc");
    const circ = 43.982;
    arc.style.strokeDashoffset = String(circ * (1 - pct / 100));
    $("ctx-btn").className = `ctx-trigger ${level}`;
    $("ctx-usage-text").textContent = `${estimated ? "≈" : ""}${fmtTokCount(used)} / ${fmtTokCount(total)}`;
    $("ctx-pct-text").textContent = `${pct}%`;
    $("ctx-rem-text").textContent = fmtTokCount(rem);
    const fill = $("ctx-bar-fill");
    fill.style.width = `${pct}%`;
    fill.className = `ctx-bar-fill ${level}`;

    const rows = [];
    if (estimated) {
      rows.push(["口径", "字符估算（尚无推理计时）"]);
    } else {
      rows.push(["口径", "上次推理实际占用"]);
    }
    if (sumPrompt > 0 && sumPromptMs > 0) {
      rows.push(["平均 Prefill 速度", `${(sumPrompt / (sumPromptMs / 1000)).toFixed(1)} tok/s`]);
    }
    if (sumDecode > 0 && sumDecodeMs > 0) {
      rows.push(["平均 Decode 速度", `${(sumDecode / (sumDecodeMs / 1000)).toFixed(1)} tok/s`]);
    }
    if (sumPrompt > 0) rows.push(["累计 Prefill", `${sumPrompt.toLocaleString()} tok`]);
    if (sumDecode > 0) rows.push(["累计 Decode", `${sumDecode.toLocaleString()} tok`]);
    if (sumCache > 0) rows.push(["KV 缓存复用", `${sumCache.toLocaleString()} tok`]);
    rows.push(["当前消息数", `${state.messages.length} 条`]);

    $("ctx-details").innerHTML = rows
      .map(([k, v]) => `<div class="ctx-detail-row"><span>${k}</span><span>${v}</span></div>`)
      .join("");

    const canCompact = Boolean(state.currentConvId && state.messages.length >= 2 && !state.streaming);
    $("compact-btn").disabled = !canCompact;
  }

  $("compact-btn").onclick = async () => {
    if (!state.currentConvId || state.streaming) return;
    const btn = $("compact-btn");
    const lbl = $("compact-btn-text");
    btn.disabled = true;
    const t0 = Date.now();
    lbl.textContent = "正在压缩上下文 · 0.0s…";
    const iv = setInterval(() => {
      lbl.textContent = `正在压缩上下文 · ${((Date.now() - t0) / 1000).toFixed(1)}s…`;
    }, 250);
    try {
      const res = await api(`/api/conversations/${state.currentConvId}/compact`, { method: "POST" });
      clearInterval(iv);
      setCtxPanel(false);
      const dropped = res && res.compaction ? res.compaction.dropped : null;
      showNoticeToast(dropped != null ? `已压缩 ${dropped} 条早期对话` : "已压缩上下文");
      await selectConversation(state.currentConvId);
    } catch (err) {
      clearInterval(iv);
      lbl.textContent = err.message || "压缩失败";
      setTimeout(() => {
        lbl.textContent = "立刻压缩上下文";
        updateContextGauge();
      }, 2000);
      return;
    }
    lbl.textContent = "立刻压缩上下文";
  };

  // Smart auto-scroll: follow ONLY when user is at bottom
  $("messages").addEventListener("scroll", () => {
    const box = $("messages");
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    state.autoScroll = dist < 48;
  });

  let noticeTimer = null;
  function showNoticeToast(msg) {
    const el = $("notice-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => el.classList.add("hidden"), 2400);
  }

  function syncTopWarning() {
    const toast = $("top-warn-toast");
    const txt = $("top-warn-text");
    const sBtn = $("send-btn");
    const modelReady = Boolean(state.status.bridge_online && state.status.llama_running);
    if (toast && txt) {
      if (state.restartingModel) {
        const el = state.switchStartedAt ? ` · ${((Date.now() - state.switchStartedAt) / 1000).toFixed(1)}s` : "";
        txt.textContent = `正在切换/启动模型${el}…`;
        toast.classList.remove("hidden");
      } else if (state.streaming) {
        // 正在推理时，status 的瞬时抖动不代表模型没启动。此时绝不显示"未启动"。
        toast.classList.add("hidden");
      } else if (!modelReady) {
        txt.textContent = "模型服务未启动";
        toast.classList.remove("hidden");
      } else {
        toast.classList.add("hidden");
      }
    }
    if (sBtn) {
      if (state.streaming) {
        // 流式中：按钮必须是"停止"且永远可点，否则用户没法中断任务
        sBtn.disabled = false;
        sBtn.classList.add("is-stop");
      } else {
        sBtn.disabled = !modelReady || state.restartingModel;
      }
    }
  }

  function savePrefs(ctx, vision) {
    state.ctxSize = ["32K", "64K", "128K"].includes(ctx) ? ctx : "32K";
    state.visionEnabled = Boolean(vision);
    state.selectedModel = getModelFromPrefs(state.ctxSize, state.visionEnabled);
    localStorage.setItem("lc_ctx_size", state.ctxSize);
    localStorage.setItem("lc_vision_enabled", String(state.visionEnabled));
    localStorage.setItem("lc_model", state.selectedModel);
    if ($("attach-btn")) {
      $("attach-btn").classList.toggle("vision-off", !state.visionEnabled);
      $("attach-btn").title = state.visionEnabled
        ? "上传图片（长按设置上下文与多模态）"
        : "多模态已关闭，点击开启（长按设置）";
    }
    if ($("ctx-ring-arc")) updateContextGauge();
  }
  savePrefs(state.ctxSize, state.visionEnabled);
  syncTopWarning();

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    if (res.status === 401 && path !== "/api/auth/login") {
      showLogin();
      throw new Error("未登录或会话已过期");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function showLogin() {
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  }

  function showApp() {
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
  }

  // Mobile drawer
  function toggleDrawer(open) {
    $("sidebar").classList.toggle("open", open);
    $("drawer-backdrop").classList.toggle("hidden", !open);
  }
  $("menu-btn").onclick = () => toggleDrawer(true);
  $("drawer-backdrop").onclick = () => toggleDrawer(false);

  // Settings Modal
  async function loadSkills() {
    try {
      const data = await api("/api/skills");
      state.skills = data.skills || [];
      const sel = $("skill-select");
      sel.innerHTML = '<option value="">自动检测关键词（推荐）</option>';
      for (const s of state.skills) {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = s.name;
        sel.appendChild(opt);
      }
      sel.value = state.skills.some((s) => s.id === state.skillId) ? state.skillId : "";
      state.skillId = sel.value;
      const validIds = new Set(state.skills.map((s) => s.id));
      state.skillIds = (state.skillIds || []).filter((id) => validIds.has(id));
      const box = $("skill-multi-list");
      if (box) {
        box.innerHTML = "";
        for (const s of state.skills) {
          const lbl = document.createElement("label");
          lbl.className = "skill-check-pill";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.value = s.id;
          cb.checked = state.skillIds.includes(s.id);
          const span = document.createElement("span");
          span.textContent = s.name;
          lbl.append(cb, span);
          box.appendChild(lbl);
        }
      }
    } catch {}
  }

  function fillSkillEditor() {
    const cur = state.skills.find((s) => s.id === $("skill-select").value);
    if (cur) {
      $("skill-id-input").value = cur.id;
      $("skill-name-input").value = cur.name;
      $("skill-triggers-input").value = (cur.triggers || []).join(", ");
      $("skill-desc-input").value = cur.description || "";
      $("skill-prompt-input").value = cur.prompt || "";
      $("skill-del-btn").classList.remove("hidden");
    } else {
      $("skill-id-input").value = "";
      $("skill-name-input").value = "";
      $("skill-triggers-input").value = "";
      $("skill-desc-input").value = "";
      $("skill-prompt-input").value = "";
      $("skill-del-btn").classList.add("hidden");
    }
  }

  $("skill-edit-toggle").onclick = () => {
    $("skill-editor").classList.toggle("hidden");
    if (!$("skill-editor").classList.contains("hidden")) fillSkillEditor();
  };
  $("skill-select").onchange = () => {
    if (!$("skill-editor").classList.contains("hidden")) fillSkillEditor();
  };
  $("skill-save-btn").onclick = async () => {
    const payload = {
      id: $("skill-id-input").value.trim() || undefined,
      name: $("skill-name-input").value.trim(),
      triggers: $("skill-triggers-input").value.trim(),
      description: $("skill-desc-input").value.trim(),
      prompt: $("skill-prompt-input").value.trim(),
    };
    const res = await api("/api/skills", { method: "POST", body: JSON.stringify(payload) });
    state.skills = res.skills || [];
    const saved = state.skills.find((s) => s.name === payload.name);
    if (saved) state.skillId = saved.id;
    await loadSkills();
    $("skill-editor").classList.add("hidden");
  };
  $("skill-del-btn").onclick = async () => {
    const sid = $("skill-id-input").value.trim();
    if (!sid) return;
    await api(`/api/skills/${sid}`, { method: "DELETE" });
    if (state.skillId === sid) state.skillId = "";
    await loadSkills();
    $("skill-editor").classList.add("hidden");
  };

  let settingsActiveTab = "system";
  let settingsProjSub = "basic";
  let editingProjId = "";
  let editingProjDraft = null;

  function normWs(p) {
    return String(p || "").trim().replace(/[\\/]+$/, "").toLowerCase();
  }

  function getActiveProject() {
    if (state.currentProjectId) {
      const p = state.projects.find((x) => x.id === state.currentProjectId);
      if (p) return p;
    }
    if (state.workspace) {
      const nw = normWs(state.workspace);
      const p = state.projects.find((x) => (x.workspaces || []).some((w) => normWs(w) === nw));
      if (p) return p;
    }
    return null;
  }

  async function loadProjects() {
    try {
      const data = await api("/api/projects");
      state.projects = data.projects || [];
      if (state.currentProjectId && !state.projects.some((p) => p.id === state.currentProjectId)) {
        state.currentProjectId = "";
      }
      if (!state.currentProjectId && state.workspace) {
        const p = getActiveProject();
        if (p) {
          state.currentProjectId = p.id;
          localStorage.setItem("lc_project_id", p.id);
        }
      }
    } catch {}
  }

  async function ensureProjectForWorkspace(wsPath) {
    const nw = normWs(wsPath);
    let p = state.projects.find((x) => (x.workspaces || []).some((w) => normWs(w) === nw));
    if (!p) {
      const parts = String(wsPath || "").split(/[\\/]+/).filter(Boolean);
      const name = parts[parts.length - 1] || "新项目";
      p = await api("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name, workspaces: [wsPath] }),
      });
      await loadProjects();
      p = state.projects.find((x) => x.id === p.id) || p;
    }
    state.currentProjectId = p.id;
    localStorage.setItem("lc_project_id", p.id);
    return p;
  }

  function switchSettingsTab(tab) {
    settingsActiveTab = tab || "system";
    document.querySelectorAll("#settings-primary-nav .settings-nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === settingsActiveTab);
    });
    document.querySelectorAll(".settings-tab-panel").forEach((p) => {
      p.classList.toggle("hidden", p.dataset.tabPanel !== settingsActiveTab);
    });
  }

  function switchProjSubTab(sub) {
    settingsProjSub = sub || "basic";
    document.querySelectorAll("#proj-subnav .settings-subnav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.sub === settingsProjSub);
    });
    document.querySelectorAll(".proj-sub-panel").forEach((p) => {
      p.classList.toggle("hidden", p.dataset.subPanel !== settingsProjSub);
    });
  }

  document.querySelectorAll("#settings-primary-nav .settings-nav-btn").forEach((b) => {
    b.onclick = () => switchSettingsTab(b.dataset.tab);
  });
  document.querySelectorAll("#proj-subnav .settings-subnav-btn").forEach((b) => {
    b.onclick = () => switchProjSubTab(b.dataset.sub);
  });

  function loadProjIntoEditor(pid) {
    const src = state.projects.find((p) => p.id === pid) || state.projects[0] || null;
    if (!src) {
      editingProjId = "";
      editingProjDraft = null;
      if ($("proj-empty-hint")) $("proj-empty-hint").classList.remove("hidden");
      if ($("proj-detail-wrap")) $("proj-detail-wrap").classList.add("hidden");
      return;
    }
    editingProjId = src.id;
    editingProjDraft = JSON.parse(JSON.stringify(src));
    if ($("proj-empty-hint")) $("proj-empty-hint").classList.add("hidden");
    if ($("proj-detail-wrap")) $("proj-detail-wrap").classList.remove("hidden");
    if ($("proj-select")) $("proj-select").value = src.id;
    if ($("proj-name-input")) $("proj-name-input").value = editingProjDraft.name || "";
    if ($("proj-sys-input")) $("proj-sys-input").value = editingProjDraft.system_prompt || "";
    renderProjWorkspaces();
    renderProjMcp();
    renderProjSkills();
  }

  function renderProjSelector() {
    const sel = $("proj-select");
    if (!sel) return;
    sel.innerHTML = "";
    state.projects.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name;
      sel.appendChild(opt);
    });
    if (!editingProjId || !state.projects.some((p) => p.id === editingProjId)) {
      editingProjId = (getActiveProject() || state.projects[0] || {}).id || "";
    }
    loadProjIntoEditor(editingProjId);
  }

  function renderProjWorkspaces() {
    const list = $("proj-ws-list");
    if (!list || !editingProjDraft) return;
    list.innerHTML = "";
    const wss = editingProjDraft.workspaces || [];
    if (!wss.length) {
      list.innerHTML = '<div class="setting-hint">暂未绑定工作区文件夹，点击右上角「+ 添加文件夹」</div>';
      return;
    }
    wss.forEach((w, idx) => {
      const row = document.createElement("div");
      row.className = "proj-ws-row";
      const txt = document.createElement("span");
      txt.className = "proj-ws-path";
      txt.textContent = (idx === 0 ? "[主] " : "") + w;
      txt.title = w;
      const btns = document.createElement("div");
      btns.className = "proj-ws-btns";
      if (idx > 0) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "mini-text-btn";
        up.textContent = "设为主目录";
        up.onclick = () => {
          editingProjDraft.workspaces.splice(idx, 1);
          editingProjDraft.workspaces.unshift(w);
          renderProjWorkspaces();
        };
        btns.appendChild(up);
      }
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "mini-text-btn danger";
      rm.textContent = "移除";
      rm.onclick = () => {
        editingProjDraft.workspaces.splice(idx, 1);
        renderProjWorkspaces();
      };
      btns.appendChild(rm);
      row.append(txt, btns);
      list.appendChild(row);
    });
  }

  function renderProjMcp() {
    if (!editingProjDraft) return;
    const cfg = editingProjDraft.mcp_config || { use_default: true };
    const inherit = cfg.use_default !== false;
    if ($("proj-mcp-inherit")) $("proj-mcp-inherit").checked = inherit;
    if ($("proj-mcp-custom")) $("proj-mcp-custom").classList.toggle("hidden", inherit);
    if ($("proj-mcp-enabled")) $("proj-mcp-enabled").checked = cfg.enabled !== false;
    const box = $("proj-mcp-tools-list");
    if (!box) return;
    box.innerHTML = "";
    const tools = state.status.mcp_tools || [];
    const disabled = new Set(cfg.disabled_tools || []);
    if (!tools.length) {
      box.innerHTML = '<span class="setting-hint">模型离线或暂无已加载的 MCP 工具</span>';
      return;
    }
    tools.forEach((t) => {
      const label = document.createElement("label");
      label.className = "skill-check-pill";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = t;
      cb.checked = !disabled.has(t);
      cb.onchange = () => {
        const cur = new Set(editingProjDraft.mcp_config.disabled_tools || []);
        if (cb.checked) cur.delete(t);
        else cur.add(t);
        editingProjDraft.mcp_config.disabled_tools = Array.from(cur);
      };
      label.append(cb, document.createTextNode(t));
      box.appendChild(label);
    });
  }

  function renderProjSkills() {
    if (!editingProjDraft) return;
    const cfg = editingProjDraft.skill_config || { use_default: true };
    const inherit = cfg.use_default !== false;
    if ($("proj-skill-inherit")) $("proj-skill-inherit").checked = inherit;
    if ($("proj-skill-custom")) $("proj-skill-custom").classList.toggle("hidden", inherit);
    const box = $("proj-skill-list");
    if (box) {
      box.innerHTML = "";
      const active = new Set(cfg.active_skills || []);
      state.skills.forEach((sk) => {
        const label = document.createElement("label");
        label.className = "skill-check-pill";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = sk.id;
        cb.checked = active.has(sk.id);
        cb.onchange = () => {
          const cur = new Set(editingProjDraft.skill_config.active_skills || []);
          if (cb.checked) cur.add(sk.id);
          else cur.delete(sk.id);
          editingProjDraft.skill_config.active_skills = Array.from(cur);
        };
        label.append(cb, document.createTextNode(sk.name));
        box.appendChild(label);
      });
    }

    // 项目级 Skill 黑名单：勾选后禁用
    const dbox = $("proj-skill-disabled-list");
    if (dbox) {
      dbox.innerHTML = "";
      const disabled = new Set(cfg.disabled_skills || []);
      state.skills.forEach((sk) => {
        const label = document.createElement("label");
        label.className = "skill-check-pill danger-pill";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = sk.id;
        cb.checked = disabled.has(sk.id);
        cb.onchange = () => {
          editingProjDraft.skill_config = editingProjDraft.skill_config || {};
          const cur = new Set(editingProjDraft.skill_config.disabled_skills || []);
          if (cb.checked) cur.add(sk.id);
          else cur.delete(sk.id);
          editingProjDraft.skill_config.disabled_skills = Array.from(cur);
          // 禁用与强制激活互斥
          if (cb.checked) {
            const act = new Set(editingProjDraft.skill_config.active_skills || []);
            act.delete(sk.id);
            editingProjDraft.skill_config.active_skills = Array.from(act);
          }
          renderProjSkills();
        };
        label.append(cb, document.createTextNode(sk.name));
        dbox.appendChild(label);
      });
      if ($("proj-skill-disabled-empty")) {
        $("proj-skill-disabled-empty").classList.toggle("hidden", state.skills.length > 0);
      }
    }
  }

  if ($("proj-select")) {
    $("proj-select").onchange = (e) => loadProjIntoEditor(e.target.value);
  }
  if ($("proj-name-input")) {
    $("proj-name-input").oninput = (e) => {
      if (editingProjDraft) editingProjDraft.name = e.target.value;
    };
  }
  if ($("proj-sys-input")) {
    $("proj-sys-input").oninput = (e) => {
      if (editingProjDraft) editingProjDraft.system_prompt = e.target.value;
    };
  }
  if ($("proj-mcp-inherit")) {
    $("proj-mcp-inherit").onchange = (e) => {
      if (!editingProjDraft) return;
      editingProjDraft.mcp_config = editingProjDraft.mcp_config || {};
      editingProjDraft.mcp_config.use_default = Boolean(e.target.checked);
      renderProjMcp();
    };
  }
  if ($("proj-mcp-enabled")) {
    $("proj-mcp-enabled").onchange = (e) => {
      if (!editingProjDraft) return;
      editingProjDraft.mcp_config = editingProjDraft.mcp_config || {};
      editingProjDraft.mcp_config.enabled = Boolean(e.target.checked);
    };
  }
  if ($("proj-skill-inherit")) {
    $("proj-skill-inherit").onchange = (e) => {
      if (!editingProjDraft) return;
      editingProjDraft.skill_config = editingProjDraft.skill_config || {};
      editingProjDraft.skill_config.use_default = Boolean(e.target.checked);
      renderProjSkills();
    };
  }
  if ($("proj-ws-add-btn")) {
    $("proj-ws-add-btn").onclick = () => {
      openWorkspaceModal({
        onPick: (wsPath) => {
          if (!editingProjDraft) return;
          editingProjDraft.workspaces = editingProjDraft.workspaces || [];
          if (!editingProjDraft.workspaces.some((w) => normWs(w) === normWs(wsPath))) {
            editingProjDraft.workspaces.push(wsPath);
          }
          renderProjWorkspaces();
        },
      });
    };
  }
  if ($("proj-new-btn")) {
    $("proj-new-btn").onclick = async () => {
      const name = prompt("新建项目名称", "新项目");
      if (!name || !name.trim()) return;
      const created = await api("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), workspaces: [] }),
      });
      await loadProjects();
      editingProjId = created.id;
      renderProjSelector();
      renderConvList();
    };
  }
  if ($("proj-del-btn")) {
    $("proj-del-btn").onclick = async () => {
      if (!editingProjId) return;
      if (!confirm("确定删除此项目配置？对话记录会保留到其它分组。")) return;
      await api(`/api/projects/${editingProjId}`, { method: "DELETE" });
      await loadProjects();
      editingProjId = "";
      renderProjSelector();
      renderConvList();
    };
  }

  async function openProjectSettings(pid, subTab = "basic") {
    editingProjId = pid || "";
    await openSettings("projects", subTab);
  }

  async function openSettings(tab = "system", subTab = "basic") {
    $("mcp-toggle").checked = state.webSearch;
    if ($("auto-expand-tools-toggle")) $("auto-expand-tools-toggle").checked = state.autoExpandTools;
    $("temp-slider").value = String(state.temperature);
    $("temp-val").textContent = state.temperature.toFixed(2);
    $("max-tok-input").value = String(state.maxTokens);
    $("top-p-input").value = String(state.topP);
    $("min-p-input").value = String(state.minP);
    $("rep-pen-input").value = String(state.repeatPenalty);
    $("sys-textarea").value = state.systemPrompt;
    switchSettingsTab(tab);
    switchProjSubTab(subTab);
    $("settings-modal").classList.remove("hidden");
    await Promise.all([refreshStatus(), loadSkills(), loadProjects()]);
    renderProjSelector();
  }
  $("settings-btn").onclick = () => openSettings("system");
  $("settings-close").onclick = () => $("settings-modal").classList.add("hidden");
  $("temp-slider").oninput = (e) => {
    $("temp-val").textContent = parseFloat(e.target.value).toFixed(2);
  };
  $("settings-save").onclick = async () => {
    state.webSearch = $("mcp-toggle").checked;
    if ($("auto-expand-tools-toggle")) {
      state.autoExpandTools = Boolean($("auto-expand-tools-toggle").checked);
      localStorage.setItem("lc_auto_expand_tools", String(state.autoExpandTools));
    }
    state.skillId = $("skill-select").value;
    const checkedSkills = Array.from(document.querySelectorAll("#skill-multi-list input:checked")).map((el) => el.value);
    state.skillIds = checkedSkills;
    state.temperature = parseFloat($("temp-slider").value || "0.7");
    state.maxTokens = Math.max(256, parseInt($("max-tok-input").value || "4096", 10));
    state.topP = parseFloat($("top-p-input").value || "0.95");
    state.minP = parseFloat($("min-p-input").value || "0.05");
    state.repeatPenalty = parseFloat($("rep-pen-input").value || "1.05");
    state.systemPrompt = $("sys-textarea").value.trim();
    localStorage.setItem("lc_web_search", String(state.webSearch));
    localStorage.setItem("lc_skill_id", state.skillId);
    localStorage.setItem("lc_skill_ids", JSON.stringify(state.skillIds));
    localStorage.setItem("lc_temp", String(state.temperature));
    localStorage.setItem("lc_max_tokens", String(state.maxTokens));
    localStorage.setItem("lc_top_p", String(state.topP));
    localStorage.setItem("lc_min_p", String(state.minP));
    localStorage.setItem("lc_rep_pen", String(state.repeatPenalty));
    localStorage.setItem("lc_sys_prompt", state.systemPrompt);
    if (editingProjDraft && editingProjId) {
      await api(`/api/projects/${editingProjId}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: (editingProjDraft.name || "").trim() || "未命名项目",
          workspaces: editingProjDraft.workspaces || [],
          mcp_config: editingProjDraft.mcp_config || { use_default: true },
          skill_config: editingProjDraft.skill_config || { use_default: true },
          system_prompt: editingProjDraft.system_prompt || "",
        }),
      });
      await loadProjects();
      const curProj = getActiveProject();
      if (curProj && curProj.workspaces && curProj.workspaces.length) {
        state.workspace = curProj.workspaces[0];
        localStorage.setItem("lc_workspace", state.workspace);
      }
      renderConvList();
    }
    $("settings-modal").classList.add("hidden");
  };

  // Login
  $("login-form").onsubmit = async (e) => {
    e.preventDefault();
    $("login-error").classList.add("hidden");
    $("login-btn").disabled = true;
    try {
      await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: $("login-user").value.trim(),
          password: $("login-pass").value,
          remember: $("login-remember").checked,
        }),
      });
      $("login-pass").value = "";
      showApp();
      await bootApp();
    } catch (err) {
      $("login-error").textContent = err.message;
      $("login-error").classList.remove("hidden");
    } finally {
      $("login-btn").disabled = false;
    }
  };

  $("logout-btn").onclick = async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    showLogin();
  };

  // Status & Control
  async function refreshStatus() {
    let ok = false;
    try {
      const st = await api("/api/status");
      // 关键：任务正在流式时，一次 /api/status 超时或返回 llama_running=false
      // 并不代表模型真的停了（长任务里 bridge 会被别的请求占着）。
      // 此时不能把界面打成"模型服务未启动"，否则横幅和按钮会和实际状态打架。
      if (state.streaming && st && st.bridge_online === false) {
        st.bridge_online = state.status.bridge_online;
      }
      if (state.streaming && st && st.llama_running === false && state.status.llama_running) {
        // 流式中偶发的假阴性：保留上一次的可用状态，等任务结束再以真实结果为准
        st.llama_running = true;
      }
      state.status = st;
      renderStatus(st);
      ok = true;
    } catch {
      // 请求失败只更新连通性提示，不粗暴地把 llama_running 判死
      if (!state.streaming) {
        state.status = { bridge_online: false, llama_running: false };
        renderStatus(state.status);
      } else {
        renderStatus(state.status);
      }
    }
    // 无论 status 成功与否，都用服务端真实任务记录校准一次按钮/横幅
    await syncRunningJobState(ok);
  }

  // 以服务端 active_job_id 为准，校准「是否真有任务在跑」以及停止按钮可用性。
  // 这是修"一半进度但提示未启动、停止按钮点不了"的核心：前端内部变量可能
  // 与实际脱节，服务端记录才是唯一可信来源。
  async function syncRunningJobState(statusKnown = false) {
    const sBtn = $("send-btn");
    if (!state.currentConvId) {
      if (sBtn) sBtn.disabled = false;
      return;
    }
    let activeJobId = null;
    try {
      const d = await api(`/api/conversations/${state.currentConvId}/messages`);
      activeJobId = d && d.active_job_id ? String(d.active_job_id) : null;
    } catch {
      return; // 拿不到就不动，避免误判
    }
    const reallyRunning = Boolean(activeJobId);
    if (reallyRunning) {
      // 正在正常流式时，不要用轮询结果覆盖 currentReqId：
      // 当前 SSE 通道掌握的那个 id 才是权威的，覆盖会让"停止"打到错误的任务上。
      if (!state.streaming) {
        state.currentReqId = activeJobId;
      }
      if (sBtn) sBtn.disabled = false;
      if (!state.streaming) {
        // 前端以为没在跑，但服务端在跑 —— 接管进度，避免"一半进度卡住"
        state.streaming = true;
        sBtn.classList.add("is-stop");
        sBtn.title = "停止生成";
        showNoticeToast("检测到后台任务仍在运行，正在接管进度…");
        // 防重入：同一 job 已在接管中就不要重复开轮询
        if (state._attachingJobId !== activeJobId) {
          state._attachingJobId = activeJobId;
          attachToRunningJob(state.currentConvId, activeJobId)
            .catch(() => {})
            .finally(() => {
              if (state._attachingJobId === activeJobId) state._attachingJobId = null;
            });
        }
      } else {
        sBtn.classList.add("is-stop");
      }
      // 有任务在跑时绝不显示"模型服务未启动"
      const toast = $("top-warn-toast");
      if (toast) toast.classList.add("hidden");
    } else if (state.streaming) {
      // 前端以为在跑、服务端说没有 —— 以服务端为准收尾
      state.streaming = false;
      state.currentReqId = null;
      if (sBtn) {
        sBtn.classList.remove("is-stop");
        sBtn.title = "发送";
        sBtn.disabled = !(state.status.bridge_online && state.status.llama_running);
      }
    } else {
      if (sBtn && !state.streaming) {
        sBtn.disabled = !(state.status.bridge_online && state.status.llama_running);
      }
    }
  }

  // 把 UI 的档位选择对齐到本机实际加载的模型，避免用户一开口就触发一次权重重载。
  function syncPrefsToActiveModel(st) {
    const active = (st && st.active_model) || "";
    if (!active || !active.startsWith("Kokona-Qwen4-")) return;
    const m = active.match(/Kokona-Qwen4-(32K|64K|128K)(-Vision)?$/);
    if (!m) return;
    const ctx = m[1];
    const vision = Boolean(m[2]);
    if (ctx === state.ctxSize && vision === state.visionEnabled) return;
    state.ctxSize = ctx;
    state.visionEnabled = vision;
    state.selectedModel = getModelFromPrefs(ctx, vision);
    localStorage.setItem("lc_ctx_size", ctx);
    localStorage.setItem("lc_vision_enabled", String(vision));
    localStorage.setItem("lc_model", state.selectedModel);
    if ($("attach-btn")) {
      $("attach-btn").classList.toggle("vision-off", !vision);
      $("attach-btn").title = vision
        ? "上传图片（长按设置上下文与多模态）"
        : "多模态已关闭，点击开启（长按设置）";
    }
    document.querySelectorAll("#attach-ctx-seg .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.ctx === ctx);
    });
    if ($("vision-popover-toggle")) $("vision-popover-toggle").checked = vision;
    if ($("ctx-ring-arc")) updateContextGauge();
  }

  function renderStatus(st) {
    // 服务端若锁定了权限档位，直接覆盖本地状态，保证 UI 与实际执行一致
    const fp = String(st.force_perm || "").trim().toLowerCase();
    if (["readonly", "confirm", "full"].includes(fp)) {
      state.forcePerm = fp;
      if (state.permMode !== fp) {
        state.permMode = fp;
        localStorage.setItem("lc_perm_mode", fp);
      }
      syncPermUI();
    } else {
      state.forcePerm = "";
    }
    const dot = $("status-dot");
    dot.className = "status-dot";
    if (!st.bridge_online) {
      dot.classList.add("offline");
      $("ctrl-bridge").textContent = "离线";
      $("ctrl-llama").textContent = "不可用";
    } else if (!st.llama_running) {
      dot.classList.add("warn");
      $("ctrl-bridge").textContent = "在线";
      $("ctrl-llama").textContent = "已关闭";
    } else {
      dot.classList.add("ok");
      $("ctrl-bridge").textContent = "在线";
      $("ctrl-llama").textContent = st.active_model ? st.active_model.replace("Kokona-Qwen4-", "") + " 运行中" : "运行中";
      syncPrefsToActiveModel(st);
    }
    syncTopWarning();

    const gpu = st.gpu || {};
    if (gpu.vram_total_mib) {
      const pct = Math.round((gpu.vram_used_mib * 100) / gpu.vram_total_mib);
      $("ctrl-gpu").textContent = `${gpu.vram_used_mib}/${gpu.vram_total_mib} MiB · ${gpu.gpu_temp}°C · ${gpu.gpu_util}%`;
      $("vram-bar").style.width = `${pct}%`;
    } else {
      $("ctrl-gpu").textContent = "—";
      $("vram-bar").style.width = "0%";
    }

    $("btn-start").disabled = !st.bridge_online || st.llama_running;
    $("btn-stop").disabled = !st.bridge_online || !st.llama_running;

    const mcpBox = $("mcp-tools-list");
    if (mcpBox) {
      const tools = st.mcp_tools && st.mcp_tools.length ? st.mcp_tools : (st.llama_running ? [] : ["web_search", "web_fetch"]);
      mcpBox.innerHTML = tools.map((t) => `<span class="mcp-tag">${escapeHtml(t)}</span>`).join("");
    }
  }

  async function runControl(action, model, expectedSeq = null) {
    $("ctrl-msg").textContent = "执行中，请稍候…";
    $("btn-start").disabled = true;
    $("btn-stop").disabled = true;
    try {
      const res = await api("/api/control", {
        method: "POST",
        body: JSON.stringify({ action, model }),
      });
      res.bridge_online = true;
      state.status = res;
      if (expectedSeq === null || expectedSeq === state.switchSeq) {
        renderStatus(res);
      }
      $("ctrl-msg").textContent = action === "stop" ? "模型已关闭并释放显存" : "操作完成";
    } catch (err) {
      $("ctrl-msg").textContent = err.message;
      await refreshStatus();
    }
  }

  $("btn-start").onclick = () => runControl("start", state.selectedModel);
  $("btn-stop").onclick = () => runControl("stop");
  $("btn-refresh").onclick = () => refreshStatus();

  async function applyModelConfig(newCtx, newVision) {
    const changed = newCtx !== state.ctxSize || newVision !== state.visionEnabled;
    if (!changed) return;
    savePrefs(newCtx, newVision);
    if (state.currentConvId) {
      await api(`/api/conversations/${state.currentConvId}`, {
        method: "PATCH",
        body: JSON.stringify({ model: state.selectedModel }),
      }).catch(() => {});
    }
    if (state.status.bridge_online && state.status.llama_running) {
      const seq = ++state.switchSeq;
      state.switchingModel = true;
      state.restartingModel = true;
      state.switchStartedAt = Date.now();
      syncTopWarning();
      const swTimer = setInterval(() => {
        if (seq === state.switchSeq && state.restartingModel) syncTopWarning();
      }, 250);
      try {
        await runControl("switch_model", state.selectedModel, seq);
      } finally {
        clearInterval(swTimer);
        if (seq === state.switchSeq) {
          state.switchingModel = false;
          state.restartingModel = false;
          state.switchStartedAt = null;
          syncTopWarning();
        }
      }
    }
  }

  function showConfirmModal(title, body, okLabel = "确认") {
    return new Promise((resolve) => {
      const m = $("confirm-modal");
      if (!m) {
        resolve(window.confirm(body));
        return;
      }
      $("confirm-modal-title").textContent = title;
      $("confirm-modal-body").textContent = body;
      $("confirm-modal-ok").textContent = okLabel;
      m.classList.remove("hidden");
      const cleanup = (val) => {
        m.classList.add("hidden");
        $("confirm-modal-ok").onclick = null;
        $("confirm-modal-cancel").onclick = null;
        m.onclick = null;
        resolve(val);
      };
      $("confirm-modal-ok").onclick = () => cleanup(true);
      $("confirm-modal-cancel").onclick = () => cleanup(false);
      m.onclick = (e) => {
        if (e.target === m) cleanup(false);
      };
    });
  }

  // Conversations
  async function loadConversations() {
    const [data] = await Promise.all([api("/api/conversations"), loadProjects()]);
    state.conversations = data.conversations || [];
    renderConvList();
  }

  function makeConvItemEl(c) {
    const item = document.createElement("div");
    item.className = "conv-item" + (c.id === state.currentConvId ? " active" : "");
    const title = document.createElement("span");
    title.className = "conv-title";
    title.textContent = c.title;
    item.appendChild(title);

    const acts = document.createElement("span");
    acts.className = "conv-actions";

    const ren = document.createElement("button");
    ren.className = "mini-btn";
    ren.title = "重命名";
    ren.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    ren.onclick = async (e) => {
      e.stopPropagation();
      const name = prompt("重命名对话", c.title);
      if (name && name.trim()) {
        await api(`/api/conversations/${c.id}`, { method: "PATCH", body: JSON.stringify({ title: name.trim() }) });
        await loadConversations();
      }
    };

    const del = document.createElement("button");
    del.className = "mini-btn";
    del.title = "删除";
    del.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
    del.onclick = async (e) => {
      e.stopPropagation();
      await api(`/api/conversations/${c.id}`, { method: "DELETE" });
      if (state.currentConvId === c.id) {
        state.currentConvId = null;
        state.messages = [];
        renderMessages();
      }
      await loadConversations();
    };

    acts.append(ren, del);
    if (c.running || state.runningConvIds.has(c.id)) {
      const sp = document.createElement("span");
      sp.className = "conv-spinner";
      sp.title = "运行中";
      item.appendChild(sp);
    }
    item.appendChild(acts);
    item.onclick = () => selectConversation(c.id);
    return item;
  }

  function renderConvGroup(list, key, label, iconSvg, items, opts = {}) {
    if (!items.length && !opts.alwaysShow) return;
    const isCollapsed = Boolean(state.collapsedGroups[key]) && !opts.forceOpen;
    const group = document.createElement("div");
    group.className = "conv-group" + (isCollapsed ? " collapsed" : "");

    const head = document.createElement("div");
    head.className = "conv-group-head";
    head.innerHTML = `
      <span class="conv-group-chev"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg></span>
      <span class="conv-group-ico">${iconSvg}</span>
      <span class="conv-group-name">${escapeHtml(label)}</span>
      <span class="conv-group-count">${items.length}</span>
    `;
    const gActs = document.createElement("span");
    gActs.className = "conv-group-acts";
    if (opts.onNew) {
      const nb = document.createElement("button");
      nb.type = "button";
      nb.className = "mini-btn";
      nb.title = "在此分组新建";
      nb.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>';
      nb.onclick = (e) => {
        e.stopPropagation();
        opts.onNew();
      };
      gActs.appendChild(nb);
    }
    if (opts.onSettings) {
      const sb = document.createElement("button");
      sb.type = "button";
      sb.className = "mini-btn";
      sb.title = "项目设置";
      sb.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
      sb.onclick = (e) => {
        e.stopPropagation();
        opts.onSettings();
      };
      gActs.appendChild(sb);
    }
    head.appendChild(gActs);
    head.onclick = () => {
      state.collapsedGroups[key] = !state.collapsedGroups[key];
      localStorage.setItem("lc_collapsed_groups", JSON.stringify(state.collapsedGroups));
      group.classList.toggle("collapsed", Boolean(state.collapsedGroups[key]));
    };

    const body = document.createElement("div");
    body.className = "conv-group-items";
    items.forEach((c) => body.appendChild(makeConvItemEl(c)));
    group.append(head, body);
    list.appendChild(group);
  }

  function renderConvList() {
    const q = $("conv-search").value.trim().toLowerCase();
    const list = $("conv-list");
    list.innerHTML = "";
    const filtered = state.conversations.filter((c) => !q || c.title.toLowerCase().includes(q));
    const forceOpen = Boolean(q);
    const folderSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    const chatSvg = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

    const usedIds = new Set();
    for (const p of state.projects) {
      const wsSet = new Set((p.workspaces || []).map(normWs));
      const pConvs = filtered.filter((c) => {
        if (c.project_id === p.id) return true;
        if (c.mode === "agent" && c.workspace && wsSet.has(normWs(c.workspace))) return true;
        return false;
      });
      pConvs.forEach((c) => usedIds.add(c.id));
      renderConvGroup(list, `proj:${p.id}`, p.name, folderSvg, pConvs, {
        alwaysShow: !q,
        forceOpen,
        onNew: () => {
          if (state.attachAbort) {
            state.attachAbort.abort();
            state.attachAbort = null;
          }
          state.currentConvId = null;
          localStorage.removeItem("lc_conv_id");
          state.mode = "agent";
          state.currentProjectId = p.id;
          state.workspace = (p.workspaces && p.workspaces[0]) || state.workspace;
          localStorage.setItem("lc_mode", "agent");
          localStorage.setItem("lc_project_id", p.id);
          if (state.workspace) localStorage.setItem("lc_workspace", state.workspace);
          state.messages = [];
          syncModeUI();
          renderConvList();
          renderMessages();
          toggleDrawer(false);
          $("prompt-input").focus();
        },
        onSettings: () => openProjectSettings(p.id, "basic"),
      });
    }

    const chatConvs = filtered.filter((c) => !usedIds.has(c.id));
    renderConvGroup(list, "chat", "Chat", chatSvg, chatConvs, {
      alwaysShow: true,
      forceOpen,
      onNew: () => {
        if (state.attachAbort) {
          state.attachAbort.abort();
          state.attachAbort = null;
        }
        state.currentConvId = null;
        localStorage.removeItem("lc_conv_id");
        state.mode = "chat";
        localStorage.setItem("lc_mode", "chat");
        state.messages = [];
        syncModeUI();
        renderConvList();
        renderMessages();
        toggleDrawer(false);
        $("prompt-input").focus();
      },
    });
  }

  $("conv-search").oninput = renderConvList;

  $("new-chat-btn").onclick = async () => {
    if (state.attachAbort) {
      state.attachAbort.abort();
      state.attachAbort = null;
    }
    state.currentConvId = null;
    localStorage.removeItem("lc_conv_id");
    state.messages = [];
    renderConvList();
    renderMessages();
    toggleDrawer(false);
    $("prompt-input").focus();
  };

  async function selectConversation(cid) {
    if (state.attachAbort) {
      state.attachAbort.abort();
      state.attachAbort = null;
    }
    state.currentConvId = cid;
    localStorage.setItem("lc_conv_id", cid);
    const conv = state.conversations.find((x) => x.id === cid);
    if (conv) {
      state.mode = conv.mode === "agent" ? "agent" : "chat";
      if (conv.workspace) state.workspace = conv.workspace;
      if (conv.project_id) {
        state.currentProjectId = conv.project_id;
        localStorage.setItem("lc_project_id", conv.project_id);
      } else if (state.mode === "agent" && state.workspace) {
        const mp = getActiveProject();
        if (mp) {
          state.currentProjectId = mp.id;
          localStorage.setItem("lc_project_id", mp.id);
        }
      }
      localStorage.setItem("lc_mode", state.mode);
      if (state.workspace) localStorage.setItem("lc_workspace", state.workspace);
      syncModeUI();
    }
    const data = await api(`/api/conversations/${cid}/messages`);
    state.messages = data.messages || [];
    renderConvList();
    renderMessages();
    toggleDrawer(false);
    if (data.active_job_id && !state.streaming) {
      attachToRunningJob(cid, data.active_job_id);
    } else if (data.dangling_job && !state.streaming) {
      // 服务端重启过：内存里的任务记录没了，但上一轮确实没跑完。
      // 明确告诉用户，并提供"重新加载进度 / 重发"入口，而不是静默卡住。
      showDanglingJobBanner(cid, data.dangling_job);
    }
  }

  // 上一轮没跑完（通常是桥接/服务重启导致记录丢失）时的提示条
  function showDanglingJobBanner(cid, info) {
    const box = $("messages");
    if (!box) return;
    const old = $("dangling-job-banner");
    if (old) old.remove();
    const el = document.createElement("div");
    el.id = "dangling-job-banner";
    el.className = "dangling-banner";
    const when = info.created_at ? new Date(info.created_at * 1000).toLocaleString("zh-CN", { hour12: false }) : "";
    el.innerHTML = '<span class="dangling-text"></span>' +
      '<button type="button" class="btn-ctrl" data-act="reload">重新加载进度</button>' +
      '<button type="button" class="btn-ctrl primary" data-act="retry">继续本轮</button>' +
      '<button type="button" class="btn-ctrl" data-act="dismiss">忽略</button>';
    el.querySelector(".dangling-text").textContent =
      `上一轮任务未正常结束${when ? "（" + when + " 开始）" : ""}，可能是服务重启导致记录丢失。`;
    el.querySelector('[data-act="reload"]').onclick = async () => {
      el.remove();
      await selectConversation(cid);
    };
    el.querySelector('[data-act="retry"]').onclick = async () => {
      el.remove();
      // 用最后一条用户消息重发
      const lastUser = [...state.messages].reverse().find((m) => m.role === "user");
      if (lastUser && lastUser.content) {
        await sendMessage(lastUser.content, false);
      } else {
        showNoticeToast("找不到可重发的用户消息");
      }
    };
    el.querySelector('[data-act="dismiss"]').onclick = () => el.remove();
    box.insertBefore(el, box.firstChild);
  }

  function escapeHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function renderInlineMd(escapedLine) {
    return escapedLine
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/~~(.+?)~~/g, "<del>$1</del>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  function renderMarkdown(text) {
    const blocks = [];
    const replaced = (text || "").replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.length;
      blocks.push(
        `<div class="code-wrap"><div class="code-head"><span>${escapeHtml(lang || "code")}</span><button type="button" data-copy-code>复制</button></div><pre><code>${escapeHtml(code)}</code></pre></div>`
      );
      return `\n@@CODEBLOCK_${idx}@@\n`;
    });

    const lines = escapeHtml(replaced).split(/\r?\n/);
    const out = [];
    let i = 0;

    function isTableSep(line) {
      return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
    }
    function splitRow(line) {
      return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => renderInlineMd(c.trim()));
    }

    while (i < lines.length) {
      const ln = lines[i];
      if (!ln.trim()) {
        i++;
        continue;
      }
      if (/^@@CODEBLOCK_\d+@@$/.test(ln.trim())) {
        out.push(ln.trim());
        i++;
        continue;
      }
      if (/^\s*([-*_])\1{2,}\s*$/.test(ln)) {
        out.push("<hr/>");
        i++;
        continue;
      }
      const hm = ln.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        const lvl = hm[1].length;
        out.push(`<h${lvl}>${renderInlineMd(hm[2])}</h${lvl}>`);
        i++;
        continue;
      }
      if (ln.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitRow(ln);
        i += 2;
        const rowsHtml = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          const cells = splitRow(lines[i]);
          rowsHtml.push("<tr>" + headers.map((_, ci) => `<td>${cells[ci] ?? ""}</td>`).join("") + "</tr>");
          i++;
        }
        out.push(
          `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rowsHtml.join("")}</tbody></table></div>`
        );
        continue;
      }
      if (/^>\s?/.test(ln)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(renderInlineMd(lines[i].replace(/^>\s?/, "")));
          i++;
        }
        out.push(`<blockquote>${qLines.join("<br/>")}</blockquote>`);
        continue;
      }
      if (/^\s*[-*+]\s+/.test(ln)) {
        const items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*[-*+]\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ul>${items.join("")}</ul>`);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(ln)) {
        const items = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ol>${items.join("")}</ol>`);
        continue;
      }
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^@@CODEBLOCK_\d+@@$/.test(lines[i].trim()) &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        pLines.push(renderInlineMd(lines[i]));
        i++;
      }
      if (pLines.length) out.push(`<p>${pLines.join("<br/>")}</p>`);
    }

    let html = out.join("");
    for (let k = 0; k < blocks.length; k++) {
      html = html.replace(`@@CODEBLOCK_${k}@@`, blocks[k]);
    }
    return html;
  }

  function bindCodeCopy(container) {
    container.querySelectorAll("[data-copy-code]").forEach((btn) => {
      btn.onclick = () => {
        const code = btn.closest(".code-wrap").querySelector("code").textContent;
        navigator.clipboard.writeText(code);
        btn.textContent = "已复制";
        setTimeout(() => (btn.textContent = "复制"), 1200);
      };
    });
  }

  function buildMessageRow(m, isLast) {
    const row = document.createElement("div");
    row.className = `msg-row ${m.role}`;

    let statusEl = null;
    let statusLbl = null;
    if (m.role === "assistant") {
      statusEl = document.createElement("div");
      statusEl.className = "msg-status" + (m.statusText ? "" : " hidden");
      statusEl.innerHTML = '<span class="shimmer-text"></span>';
      statusLbl = statusEl.querySelector(".shimmer-text");
      if (m.statusText) statusLbl.textContent = m.statusText;
      row.appendChild(statusEl);
    }

    const bubble = document.createElement("div");
    bubble.className = "msg-bubble" + (m.role === "user" && (m.content || "").includes("\n") ? " multiline" : "");

    let traceEl = null;
    if (!m._expanded) m._expanded = {};

    function getSections() {
      if (Array.isArray(m.sections) && m.sections.length) return m.sections;
      if (m.meta && Array.isArray(m.meta.sections) && m.meta.sections.length) return m.meta.sections;
      const out = [];
      // 手动压缩写进来的消息：没有 sections 时用 meta.compaction 还原成可见事件
      const comp = m.meta && m.meta.compaction;
      if (comp && typeof comp === "object") {
        out.push({
          type: "compaction",
          kind: comp.kind || "manual",
          trigger: comp.trigger || "user",
          dropped: comp.dropped,
          kept: comp.kept,
          summary: comp.summary || "",
          archive: Array.isArray(comp.archive) ? comp.archive : [],
          at: comp.at,
        });
        return out;
      }
      if (m.reasoning) out.push({ type: "reasoning", content: m.reasoning });
      if (m.content) out.push({ type: "text", content: m.content });
      return out;
    }

    function formatToolLabel(sec) {
      let argsObj = null;
      try { argsObj = sec.args ? JSON.parse(sec.args) : null; } catch {}
      const name = sec.name || "工具";
      const verbMap = {
        web_search: ["正在搜索", "已搜索"],
        web_fetch: ["正在抓取", "已抓取"],
        list_dir: ["正在列目录", "已列目录"],
        read_file: ["正在读取", "已读取"],
        write_file: ["正在写入", "已写入"],
        edit_file: ["正在编辑", "已编辑"],
        run_command: ["正在执行", "已执行"],
      };
      const pair = verbMap[name];
      const verb = pair ? (sec.pending ? pair[0] : pair[1]) : (sec.pending ? `正在调用 ${name}` : `已调用 ${name}`);
      let target = "";
      if (argsObj && typeof argsObj === "object") {
        target = argsObj.query || argsObj.url || argsObj.q || argsObj.path || argsObj.command || "";
        if (target && typeof target === "string") {
          if (target.length > 120) target = target.slice(0, 120) + "…";
          target = `'${target}'`;
        } else {
          target = "";
        }
      }
      return { verb, target, argsObj };
    }

    function fmtElapsed(sec) {
      if (!sec.started_at) return "";
      const end = sec.ended_at || (sec.pending ? (m._confirmPausedAt || Date.now()) : null);
      if (!end) return "";
      const s = Math.max(0, end - sec.started_at) / 1000;
      return s >= 60 ? `${Math.floor(s / 60)}分${Math.floor(s % 60)}秒` : `${s.toFixed(sec.ended_at ? 2 : 1)}s`;
    }

    function fmtThinkTime() {
      const ms = m.meta && m.meta.thinking_ms;
      if (ms !== undefined && ms > 0) return `${(ms / 1000).toFixed(1)}s`;
      if (m._thinkStart && isLast && state.streaming) {
        const end = m._thinkEnd || m._confirmPausedAt || Date.now();
        return `${Math.max(0.1, (end - m._thinkStart) / 1000).toFixed(1)}s`;
      }
      return "";
    }

    function buildConfirmCard(sec) {
      const box = document.createElement("div");
      box.className = "perm-confirm-card";
      const ttl = document.createElement("div");
      ttl.className = "perm-confirm-title";
      ttl.textContent = sec.decided === "allow"
        ? `已允许执行：${sec.tool}`
        : sec.decided === "deny"
        ? `已拒绝执行：${sec.tool}`
        : `请求操作权限：${sec.tool}`;
      const pre = document.createElement("pre");
      pre.className = "perm-confirm-code";
      pre.textContent = sec.args && sec.args.command ? sec.args.command : JSON.stringify(sec.args || {}, null, 2);
      box.append(ttl, pre);
      if (!sec.decided) {
        const actsRow = document.createElement("div");
        actsRow.className = "perm-confirm-actions";
        const decide = async (allow) => {
          sec.decided = allow ? "allow" : "deny";
          if (m._confirmPausedAt) {
            const pausedMs = Math.max(0, Date.now() - m._confirmPausedAt);
            if (m._thinkStart) m._thinkStart += pausedMs;
            if (typeof m._onConfirmResume === "function") m._onConfirmResume(pausedMs);
            getSections().forEach((s) => {
              if (s.type === "tool_call" && s.pending && s.started_at) s.started_at += pausedMs;
            });
            m._confirmPausedAt = null;
          }
          await api("/api/chat/confirm", { method: "POST", body: JSON.stringify({ confirm_id: sec.confirm_id, allow }) }).catch(() => {});
          renderAgentTrace();
        };
        const denyBtn = document.createElement("button");
        denyBtn.type = "button";
        denyBtn.className = "btn-ctrl danger";
        denyBtn.textContent = "拒绝";
        denyBtn.onclick = () => decide(false);
        const allowBtn = document.createElement("button");
        allowBtn.type = "button";
        allowBtn.className = "btn-ctrl primary";
        allowBtn.textContent = "允许执行";
        allowBtn.onclick = () => decide(true);
        actsRow.append(denyBtn, allowBtn);
        box.appendChild(actsRow);
      }
      return box;
    }

    function buildToolCard(sec, idx) {
      const isOpen = m._expanded[idx] !== undefined ? Boolean(m._expanded[idx]) : state.autoExpandTools;
      const card = document.createElement("div");
      card.className = "agent-exec-card";
      const head = document.createElement("div");
      head.className = "agent-exec-head";
      const left = document.createElement("div");
      left.className = "agent-exec-left";
      const info = formatToolLabel(sec);
      const name = sec.name || "工具";
      const badge = document.createElement("span");
      badge.className = "agent-exec-badge";
      badge.textContent =
        name === "run_command" ? "pwsh 7" :
        name === "web_search" ? "web" :
        name === "web_fetch" ? "fetch" :
        name === "list_dir" ? "dir" :
        name === "read_file" ? "read" :
        name === "write_file" ? "write" :
        name === "edit_file" ? "edit" : name;
      const tgt = document.createElement("span");
      tgt.className = "agent-exec-target";
      let argSummary = info.target || "";
      if (!argSummary && info.argsObj && typeof info.argsObj === "object") {
        argSummary = info.argsObj.command || info.argsObj.path || info.argsObj.url || info.argsObj.query || "";
      }
      tgt.textContent = argSummary;
      left.append(badge, tgt);
      const st = document.createElement("span");
      st.className = "agent-exec-status " + (sec.pending ? "running" : sec.error ? "err" : "ok");
      const elStr = fmtElapsed(sec);
      st.textContent = sec.status === "streaming_args"
        ? "生成参数中…"
        : sec.pending
          ? `运行中${elStr ? " · " + elStr : ""}`
          : sec.error
            ? `失败${elStr ? " · " + elStr : ""}`
            : `完成${elStr ? " · " + elStr : ""}` || "完成";
      st.dataset.toolIdx = String(idx);
      head.append(left, st);

      const body = document.createElement("div");
      body.className = "agent-exec-body" + (isOpen ? "" : " hidden");
      if (sec.args) {
        const inLbl = document.createElement("div");
        inLbl.className = "tool-io-label";
        inLbl.textContent = "输入";
        body.appendChild(inLbl);
        const preIn = document.createElement("pre");
        preIn.className = "tool-output-pre" + (sec.status === "streaming_args" ? " tool-typewriter" : "");
        if (sec.status !== "streaming_args" && info.argsObj && typeof info.argsObj === "object" && !Array.isArray(info.argsObj)) {
          preIn.textContent = Object.entries(info.argsObj)
            .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
            .join("\n");
        } else {
          preIn.textContent = sec.args;
        }
        body.appendChild(preIn);
      }
      if (sec.result !== undefined) {
        const outLbl = document.createElement("div");
        outLbl.className = "tool-io-label" + (sec.args ? " spaced" : "");
        outLbl.textContent = "输出";
        body.appendChild(outLbl);
        const preOut = document.createElement("pre");
        preOut.className = "tool-output-pre";
        preOut.textContent = sec.result || "(空)";
        body.appendChild(preOut);
      }
      head.onclick = () => {
        const cur = m._expanded[idx] !== undefined ? Boolean(m._expanded[idx]) : state.autoExpandTools;
        const next = !cur;
        m._expanded[idx] = next;
        m._manualExpanded = m._manualExpanded || {};
        m._manualExpanded[idx] = true;
        body.classList.toggle("hidden", !next);
      };
      card.append(head, body);
      return card;
    }

    function buildCompactionCard(sec, idx) {
      const key = `c${idx}`;
      const isOpen = m._groupOpen && m._groupOpen[key] !== undefined ? Boolean(m._groupOpen[key]) : false;
      const card = document.createElement("div");
      card.className = "compaction-card" + (isOpen ? " open" : "");
      const head = document.createElement("div");
      head.className = "compaction-head";
      const ico = document.createElement("span");
      ico.className = "compaction-ico";
      ico.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M4 12h10"/><path d="M4 17h6"/><path d="m17 15 3 3-3 3"/><path d="M20 18h-5"/></svg>';
      const left = document.createElement("div");
      left.className = "compaction-left";
      const ttl = document.createElement("span");
      ttl.className = "compaction-title";
      ttl.textContent = sec.kind === "auto" ? "上下文已自动压缩" : "上下文已压缩";
      const sub = document.createElement("span");
      sub.className = "compaction-sub";
      const atTxt = sec.at ? new Date(Number(sec.at) * 1000).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      sub.textContent = `丢弃 ${sec.dropped != null ? sec.dropped : "?"} 条 · 保留 ${sec.kept != null ? sec.kept : "?"} 条${atTxt ? " · " + atTxt : ""}`;
      left.append(ttl, sub);
      const chev = document.createElement("span");
      chev.className = "collapsible-chevron";
      chev.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
      head.append(ico, left, chev);

      const body = document.createElement("div");
      body.className = "compaction-body" + (isOpen ? "" : " hidden");
      if (sec.summary) {
        const l1 = document.createElement("div");
        l1.className = "tool-io-label";
        l1.textContent = "压缩后摘要（当前上下文里的样子）";
        const p1 = document.createElement("pre");
        p1.className = "tool-output-pre";
        p1.textContent = sec.summary;
        body.append(l1, p1);
      }
      const arch = Array.isArray(sec.archive) ? sec.archive : [];
      if (arch.length) {
        const tbtn = document.createElement("button");
        tbtn.type = "button";
        tbtn.className = "compaction-archive-toggle";
        tbtn.textContent = `查看压缩前原文（${arch.length} 条）`;
        const wrap = document.createElement("div");
        wrap.className = "compaction-archive hidden";
        arch.forEach((item) => {
          const row = document.createElement("div");
          row.className = "compaction-archive-row";
          const tag = document.createElement("span");
          tag.className = "compaction-archive-role role-" + (item.role || "user");
          tag.textContent = item.role === "user" ? "我" : item.role === "tool" ? "工具" : item.role === "system" ? "系统" : "AI";
          const pre = document.createElement("pre");
          pre.className = "compaction-archive-text";
          pre.textContent = (item.content || "") + (item.truncated ? "\n…（内容过长，已截断）" : "");
          row.append(tag, pre);
          wrap.appendChild(row);
        });
        tbtn.onclick = () => {
          const nowHidden = wrap.classList.toggle("hidden");
          tbtn.textContent = nowHidden ? `查看压缩前原文（${arch.length} 条）` : `收起压缩前原文（${arch.length} 条）`;
        };
        body.append(tbtn, wrap);
      }
      head.onclick = () => {
        const nowOpen = !(m._groupOpen && m._groupOpen[key]);
        m._groupOpen = m._groupOpen || {};
        m._groupOpen[key] = nowOpen;
        card.classList.toggle("open", nowOpen);
        body.classList.toggle("hidden", !nowOpen);
        chev.style.transform = nowOpen ? "rotate(0deg)" : "";
      };
      card.append(head, body);
      return card;
    }

    // 流式期间 tool_delta 每个参数分片都会要求重绘。若每次全量重建，卡片会被
    // 反复销毁/插入，导致点不中、状态文字瞬间为空。这里比对结构签名，无实质变化就跳过。
    function traceSignature(secs) {
      const parts = [];
      for (const s of secs) {
        const type = s.type || "";
        if (type === "text" || type === "reasoning") {
          parts.push(type + ":" + (s.content || "").length);
        } else if (type === "tool_call") {
          parts.push("tc:" + (s.tool_call_id || "") + ":" + (s.name || "") +
            ":" + (s.args || "").length + ":" + (s.status || "") +
            ":" + (s.error ? 1 : 0) + ":" + ((s.result || "").length));
        } else if (type === "skill") {
          parts.push("sk:" + (s.skills || []).map((x) => x.id || x.name).join(",") + ":" + (s.reinjected ? 1 : 0));
        } else if (type === "compaction") {
          parts.push("cp:" + (s.at || 0) + ":" + (s.dropped || 0) + ":" + ((s.archive || []).length));
        } else if (type === "tool_confirm") {
          parts.push("cf:" + (s.confirm_id || "") + ":" + (s.decided || ""));
        } else {
          parts.push(type);
        }
      }
      return parts.join("|");
    }

    function renderAgentTrace() {
      if (!traceEl) return;
      const secs = getSections();
      const sig = traceSignature(secs) + "||live:" + (isLast && state.streaming ? 1 : 0) +
        "||err:" + (m.error || (m.meta && m.meta.error) || "") +
        "||hint:" + (m._unfinishedHint ? 1 : 0);
      if (traceEl.dataset.sig === sig) return;
      traceEl.dataset.sig = sig;
      traceEl.innerHTML = "";
      const isLiveMsg = isLast && state.streaming;

      function appendTraceItem(container, sec, idx) {
        if (sec.type === "skill") {
          const sr = document.createElement("div");
          sr.className = "skill-log-row";
          const names = (sec.skills || []).map((x) => x.name || x.id).join("、");
          sr.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg><span class="skill-log-lbl"></span><span class="skill-log-names"></span>';
          sr.querySelector(".skill-log-lbl").textContent = sec.reinjected ? "已重注完整技能" : "已调用技能";
          sr.querySelector(".skill-log-names").textContent = names;
          container.appendChild(sr);
          return;
        }
        if (sec.type === "reasoning") {
          const rs = document.createElement("div");
          rs.className = "reasoning-scroll";
          rs.textContent = sec.content || "";
          container.appendChild(rs);
          return;
        }
        if (sec.type === "tool_confirm") {
          container.appendChild(buildConfirmCard(sec));
          return;
        }
        if (sec.type === "tool_call") {
          // 网页搜索 / 抓取 / 本地 Agent 工具统一卡片，样式与展开行为一致
          container.appendChild(buildToolCard(sec, idx));
        }
      }

      // 一段连续的过程信息（思考/工具/技能）折叠成一个块
      function buildProcessBlock(items, startIdx) {
        const hasReasoning = items.some((it) => it.sec.type === "reasoning");
        const key = `g${startIdx}`;
        // 有工具正在执行时必须展开：否则用户看不到「正在搜索/正在执行」，
        // 界面像卡住一样，也点不到卡片。用户手动折叠过的除外。
        const hasRunningTool = isLiveMsg && items.some(
          (it) => it.sec.type === "tool_call" && it.sec.pending
        );
        const userSetKey = m._groupOpen && m._groupOpen[key] !== undefined;
        let openState;
        if (startIdx === 0 && m._thinkOpen !== undefined) {
          openState = Boolean(m._thinkOpen);
        } else if (userSetKey) {
          openState = Boolean(m._groupOpen[key]);
        } else {
          openState = Boolean(hasRunningTool);
        }
        const live = isLiveMsg && !m._confirmPausedAt && items.some((it) => it.sec.pending);

        const blk = document.createElement("div");
        blk.className = "collapsible-block" + (openState ? " open" : "");

        const trig = document.createElement("button");
        trig.type = "button";
        trig.className = "collapsible-trigger";

        const leftEl = document.createElement("div");
        leftEl.className = "collapsible-left";
        const title = document.createElement("span");
        title.className = "collapsible-title" + (live && hasReasoning ? " shimmer-text" : "");
        title.textContent = hasReasoning ? (live ? "思考中…" : "思考过程") : "执行过程";
        leftEl.appendChild(title);
        trig.appendChild(leftEl);

        const timeEl = document.createElement("span");
        timeEl.className = "collapsible-trailing";
        if (hasReasoning) {
          timeEl.dataset.thinkTimer = "1";
          timeEl.textContent = fmtThinkTime();
        }
        trig.appendChild(timeEl);

        const chev = document.createElement("span");
        chev.className = "collapsible-chevron";
        chev.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
        trig.appendChild(chev);
        blk.appendChild(trig);

        const bodyWrap = document.createElement("div");
        bodyWrap.className = "collapsible-body-wrap" + (openState ? "" : " hidden");
        const bodyEl = document.createElement("div");
        bodyEl.className = "collapsible-body";
        items.forEach((it) => appendTraceItem(bodyEl, it.sec, it.idx));
        bodyWrap.appendChild(bodyEl);
        blk.appendChild(bodyWrap);

        trig.onclick = () => {
          const nowOpen = !(startIdx === 0 && m._thinkOpen !== undefined
            ? Boolean(m._thinkOpen)
            : (m._groupOpen && m._groupOpen[key] !== undefined ? Boolean(m._groupOpen[key]) : false));
          if (startIdx === 0) m._thinkOpen = nowOpen;
          m._groupOpen = m._groupOpen || {};
          m._groupOpen[key] = nowOpen;
          blk.classList.toggle("open", nowOpen);
          bodyWrap.classList.toggle("hidden", !nowOpen);
        };
        return blk;
      }

      // 严格按 section 原始顺序渲染：正文永远可见，过程信息才折叠。
      // 这样 Qwen4 的「正文 → 思考 → 正文」交替输出不会被吞进思考块。
      let buf = [];
      let bufStart = -1;
      const flush = () => {
        if (!buf.length) return;
        traceEl.appendChild(buildProcessBlock(buf, bufStart));
        buf = [];
        bufStart = -1;
      };

      secs.forEach((sec, idx) => {
        if (sec.type === "text") {
          if (!(sec.content || "")) return;
          flush();
          const md = document.createElement("div");
          md.className = "agent-trace-text md-body";
          md.innerHTML = renderMarkdown(sec.content);
          bindCodeCopy(md);
          traceEl.appendChild(md);
          return;
        }
        if (sec.type === "compaction") {
          flush();
          traceEl.appendChild(buildCompactionCard(sec, idx));
          return;
        }
        if (sec.type === "tool_confirm") {
          flush();
          traceEl.appendChild(buildConfirmCard(sec));
          return;
        }
        if (bufStart < 0) bufStart = idx;
        buf.push({ sec, idx });
      });
      flush();

      const errText = m.error || (m.meta && m.meta.error) || "";
      if (errText) {
        const eb = document.createElement("div");
        eb.className = "msg-error-box";
        eb.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg><span></span>';
        eb.querySelector("span").textContent = errText;
        traceEl.appendChild(eb);
      }

      if (!isLiveMsg && isLast && m._unfinishedHint) {
        const hb = document.createElement("div");
        hb.className = "msg-continue-hint";
        hb.innerHTML = '<span>模型似乎未完成就提前停下了</span><button type="button" class="btn-continue-step">继续执行</button>';
        hb.querySelector("button").onclick = () => {
          m._unfinishedHint = false;
          hb.remove();
          sendMessage("请继续执行你刚才提到的下一步。");
        };
        traceEl.appendChild(hb);
      }
    }

    function renderBubbleView() {
      bubble.innerHTML = "";
      if (m.role === "user") {
        const imgs = (m.meta && Array.isArray(m.meta.images) ? m.meta.images : m.images) || [];
        if (imgs.length) {
          const imgWrap = document.createElement("div");
          imgWrap.className = "msg-images";
          imgs.forEach((src) => {
            const im = document.createElement("img");
            im.className = "msg-image-item";
            im.src = src;
            im.alt = "用户上传图片";
            im.onclick = () => {
              const w = window.open("", "_blank");
              if (w) {
                w.document.write(`<title>图片预览</title><body style="margin:0;background:#111;display:flex;align-items:center;justify-content:center;min-height:100vh;"><img src="${src}" style="max-width:100%;max-height:100vh;object-fit:contain;"/></body>`);
              }
            };
            imgWrap.appendChild(im);
          });
          bubble.appendChild(imgWrap);
        }
        if (m.content) {
          const txtNode = document.createElement("div");
          txtNode.textContent = m.content;
          bubble.appendChild(txtNode);
        }
      } else {
        traceEl = document.createElement("div");
        traceEl.className = "agent-trace";
        bubble.appendChild(traceEl);
        renderAgentTrace();
      }
    }
    renderBubbleView();
    row.appendChild(bubble);

    let infoRow = null;
    let tel = null;
    let statsToggle = null;
    let btnRead = null;
    let btnGen = null;
    let statsView = "gen";

    if (m.role === "assistant") {
      infoRow = document.createElement("div");
      infoRow.className = "msg-info" + (isLast ? "" : " message-meta");

      const modelBadge = document.createElement("button");
      modelBadge.type = "button";
      modelBadge.className = "msg-model-badge";
      modelBadge.title = "点击复制模型名";
      const modelName = m.model || state.selectedModel || "Kokona-Qwen4";
      modelBadge.textContent = modelName;
      modelBadge.onclick = () => {
        navigator.clipboard.writeText(modelName);
        modelBadge.style.color = "var(--ok)";
        setTimeout(() => (modelBadge.style.color = ""), 900);
      };
      infoRow.appendChild(modelBadge);

      statsToggle = document.createElement("div");
      statsToggle.className = "stats-toggle hidden";
      btnRead = document.createElement("button");
      btnRead.type = "button";
      btnRead.className = "stats-toggle-btn";
      btnRead.title = "上下文处理 (Prefill)";
      btnRead.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 7v14"/><path d="M16 12h2"/><path d="M16 8h2"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/><path d="M6 12h2"/><path d="M6 8h2"/></svg>';
      btnGen = document.createElement("button");
      btnGen.type = "button";
      btnGen.className = "stats-toggle-btn active";
      btnGen.title = "生成阶段 (Decode)";
      btnGen.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>';
      btnRead.onclick = () => { statsView = "read"; syncTelemetry(m.meta); };
      btnGen.onclick = () => { statsView = "gen"; syncTelemetry(m.meta); };
      statsToggle.append(btnRead, btnGen);
      infoRow.appendChild(statsToggle);

      tel = document.createElement("div");
      tel.className = "msg-telemetry";
      infoRow.appendChild(tel);
      row.appendChild(infoRow);
    }

    const acts = document.createElement("div");
    acts.className =
      "msg-actions-row" +
      (m.role === "user" || !isLast ? " message-meta" : "") +
      (m.role === "assistant" && isLast && state.streaming ? " hidden" : "");

    const copyBtn = document.createElement("button");
    copyBtn.className = "msg-icon-btn";
    copyBtn.type = "button";
    copyBtn.title = "复制";
    copyBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.onclick = () => {
      if (state.streaming) return;
      navigator.clipboard.writeText(m.content || "");
      copyBtn.style.color = "var(--ok)";
      setTimeout(() => (copyBtn.style.color = ""), 1000);
    };
    acts.appendChild(copyBtn);

    const editBtn = document.createElement("button");
    editBtn.className = "msg-icon-btn";
    editBtn.type = "button";
    editBtn.title = "编辑";
    editBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
    editBtn.onclick = () => {
      if (state.streaming) return;
      bubble.innerHTML = "";
      const editBox = document.createElement("div");
      editBox.className = "msg-edit-box";
      const ta = document.createElement("textarea");
      ta.value = m.content || "";
      const actRow = document.createElement("div");
      actRow.className = "msg-edit-actions";
      const cancelB = document.createElement("button");
      cancelB.className = "btn-ctrl";
      cancelB.type = "button";
      cancelB.textContent = "取消";
      cancelB.onclick = renderBubbleView;
      const saveB = document.createElement("button");
      saveB.className = "btn-ctrl primary";
      saveB.type = "button";
      saveB.textContent = m.role === "user" ? "保存并重发" : "保存";
      saveB.onclick = async () => {
        const newVal = ta.value.trim();
        if (!newVal) return;
        if (m.role === "user") {
          if (m.id) {
            await api(`/api/messages/${m.id}`, { method: "DELETE", body: JSON.stringify({ truncate_from: true }) }).catch(() => {});
          }
          const idx = state.messages.indexOf(m);
          if (idx >= 0) state.messages = state.messages.slice(0, idx);
          renderMessages();
          await sendMessage(newVal, false);
        } else {
          m.content = newVal;
          if (m.id) {
            await api(`/api/messages/${m.id}`, { method: "PATCH", body: JSON.stringify({ content: newVal }) }).catch(() => {});
          }
          renderBubbleView();
        }
      };
      actRow.append(cancelB, saveB);
      editBox.append(ta, actRow);
      bubble.appendChild(editBox);
      ta.focus();
    };
    acts.appendChild(editBtn);

    let regenBtn = null;
    if (m.role === "assistant") {
      regenBtn = document.createElement("button");
      regenBtn.className = "msg-icon-btn" + (isLast && !state.streaming ? "" : " hidden");
      regenBtn.type = "button";
      regenBtn.title = "重新生成";
      regenBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
      regenBtn.onclick = () => sendMessage(null, true);
      acts.appendChild(regenBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.className = "msg-icon-btn danger";
    delBtn.type = "button";
    delBtn.title = "删除";
    delBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
    delBtn.onclick = async () => {
      if (state.streaming) return;
      if (m.id) await api(`/api/messages/${m.id}`, { method: "DELETE" }).catch(() => {});
      state.messages = state.messages.filter((x) => x !== m);
      renderMessages();
    };
    acts.appendChild(delBtn);

    if (m.role === "assistant" && m.meta && Array.isArray(m.meta.versions) && m.meta.versions.length > 1) {
      const vers = m.meta.versions;
      let curIdx = Number.isInteger(m.meta.active_version) ? m.meta.active_version : vers.length - 1;
      curIdx = Math.max(0, Math.min(vers.length - 1, curIdx));
      const pager = document.createElement("div");
      pager.className = "msg-ver-pager";
      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "msg-ver-btn";
      prevBtn.title = "上一版本";
      prevBtn.textContent = "‹";
      const lbl = document.createElement("span");
      lbl.className = "msg-ver-lbl";
      lbl.textContent = `${curIdx + 1} / ${vers.length}`;
      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "msg-ver-btn";
      nextBtn.title = "下一版本";
      nextBtn.textContent = "›";

      const switchVer = async (nextIdx) => {
        if (state.streaming || nextIdx < 0 || nextIdx >= vers.length || nextIdx === curIdx) return;
        curIdx = nextIdx;
        const v = vers[curIdx];
        m.content = v.content || "";
        m.reasoning = v.reasoning || "";
        m.meta = { ...(v.meta || {}), versions: vers, active_version: curIdx };
        m._expanded = {};
        lbl.textContent = `${curIdx + 1} / ${vers.length}`;
        prevBtn.disabled = curIdx === 0;
        nextBtn.disabled = curIdx === vers.length - 1;
        renderBubbleView();
        syncTelemetry(m.meta);
        updateContextGauge();
        if (m.id) {
          await api(`/api/messages/${m.id}`, {
            method: "PATCH",
            body: JSON.stringify({ active_version: curIdx }),
          }).catch(() => {});
        }
      };
      prevBtn.disabled = curIdx === 0;
      nextBtn.disabled = curIdx === vers.length - 1;
      prevBtn.onclick = () => switchVer(curIdx - 1);
      nextBtn.onclick = () => switchVer(curIdx + 1);
      pager.append(prevBtn, lbl, nextBtn);
      acts.appendChild(pager);
    }

    row.appendChild(acts);

    // 时间轴：用户消息显示发送时间；助手消息显示完成时间与「等了多少」
    const stamp = document.createElement("div");
    stamp.className = "msg-stamp" + (m.role === "user" ? " is-user" : "");
    function fmtStamp(sec) {
      if (!sec) return "";
      const d = new Date(Number(sec) * 1000);
      const now = new Date();
      const sameDay = d.toDateString() === now.toDateString();
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      if (sameDay) return `${hh}:${mm}`;
      return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
    }
    function fmtWait(ms) {
      if (!ms || ms < 0) return "";
      const s = ms / 1000;
      if (s < 60) return `${s.toFixed(1)}s`;
      return `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
    }
    function renderStamp() {
      const meta = m.meta || {};
      if (m.role === "user") {
        const sent = m.created_at || meta.user_sent_at;
        stamp.innerHTML = "";
        if (sent) {
          const t = document.createElement("span");
          t.textContent = `${fmtStamp(sent)} 发送`;
          stamp.appendChild(t);
        }
        return;
      }
      stamp.innerHTML = "";
      const done = meta.finished_at || m.created_at;
      const sent = meta.user_sent_at || (function () {
        const i = state.messages.indexOf(m);
        for (let j = i - 1; j >= 0; j--) {
          if (state.messages[j].role === "user") return state.messages[j].created_at || (state.messages[j].meta || {}).user_sent_at;
        }
        return 0;
      })();
      if (done) {
        const t1 = document.createElement("span");
        t1.textContent = `${fmtStamp(done)} 完成`;
        stamp.appendChild(t1);
      }
      const wait = meta.elapsed_ms || (sent && done ? Math.max(0, (done - sent) * 1000) : 0);
      if (wait) {
        const t2 = document.createElement("span");
        t2.className = "stamp-sep";
        t2.textContent = "·";
        const t3 = document.createElement("span");
        t3.textContent = `用时 ${fmtWait(wait)}`;
        stamp.append(t2, t3);
      }
    }
    renderStamp();
    row.appendChild(stamp);

    const ICON_WORD = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/></svg>';
    const ICON_CLOCK = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
    const ICON_GAUGE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';
    const ICON_CACHE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>';

    function makeBadge(iconSvg, val, tip) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "stat-badge";
      b.title = tip + "（点击复制）";
      b.innerHTML = iconSvg + "<span></span>";
      b.querySelector("span").textContent = val;
      b.onclick = () => {
        navigator.clipboard.writeText(val);
        b.style.color = "var(--ok)";
        setTimeout(() => (b.style.color = ""), 800);
      };
      return b;
    }

    function fmtMs(ms) {
      const s = Number(ms || 0) / 1000;
      return s >= 60 ? `${Math.floor(s / 60)}m ${(s % 60).toFixed(1)}s` : `${s.toFixed(2)}s`;
    }

    function syncTelemetry(metaObj) {
      if (m.role !== "assistant" || !tel) return;
      acts.classList.toggle("hidden", Boolean(isLast && state.streaming));
      if (regenBtn) regenBtn.classList.toggle("hidden", !isLast || state.streaming);
      renderStamp();
      tel.innerHTML = "";
      if (!metaObj) return;

      const hasPrompt = Boolean(metaObj.prompt_n && metaObj.prompt_ms);
      if (statsToggle) {
        statsToggle.classList.toggle("hidden", !hasPrompt);
        btnRead.classList.toggle("active", statsView === "read");
        btnGen.classList.toggle("active", statsView === "gen");
      }

      if (statsView === "read" && hasPrompt) {
        tel.appendChild(makeBadge(ICON_WORD, `${Number(metaObj.prompt_n).toLocaleString()} tok`, "输入词数"));
        tel.appendChild(makeBadge(ICON_CLOCK, fmtMs(metaObj.prompt_ms), "处理耗时"));
        if (metaObj.prompt_tps) {
          tel.appendChild(makeBadge(ICON_GAUGE, `${Number(metaObj.prompt_tps).toFixed(2)} tok/s`, "处理速度"));
        }
        if (metaObj.cache_n) {
          tel.appendChild(makeBadge(ICON_CACHE, `${Number(metaObj.cache_n).toLocaleString()} 缓存`, "KV 缓存命中"));
        }
        return;
      }

      const tok = metaObj.live_tok ?? metaObj.predicted_n;
      const ms = metaObj.live_ms ?? metaObj.predicted_ms;
      const tps = metaObj.live_tps ?? metaObj.tps;
      if (tok) tel.appendChild(makeBadge(ICON_WORD, `${Number(tok).toLocaleString()} tok`, "生成词数"));
      if (ms !== undefined && ms > 0) tel.appendChild(makeBadge(ICON_CLOCK, fmtMs(ms), "生成耗时"));
      if (tps) tel.appendChild(makeBadge(ICON_GAUGE, `${Number(tps).toFixed(2)} tok/s`, "生成速度"));
    }
    syncTelemetry(m.meta);

    return {
      row,
      setStatus(txt) {
        if (!statusEl) return;
        m.statusText = txt || "";
        statusEl.classList.toggle("hidden", !txt);
        if (txt) statusLbl.textContent = txt;
      },
      syncTelemetry,
      syncToolTimers() {
        if (!traceEl) return;
        const secs = getSections();
        traceEl.querySelectorAll("[data-tool-idx]").forEach((el) => {
          const sec = secs[Number(el.dataset.toolIdx)];
          if (sec && sec.pending) el.textContent = fmtElapsed(sec);
        });
        const tt = traceEl.querySelector("[data-think-timer]");
        if (tt) tt.textContent = fmtThinkTime();
      },
      updateContent() {
        renderAgentTrace();
        syncTelemetry(m.meta);
      },
    };
  }

  let wsModalCallback = null;

  async function saveWorkspaceChoice(ws) {
    state.workspace = ws;
    localStorage.setItem("lc_workspace", ws);
    const list = [ws, ...state.recentWorkspaces.filter((x) => x !== ws)].slice(0, 6);
    state.recentWorkspaces = list;
    localStorage.setItem("lc_recent_workspaces", JSON.stringify(list));
    try {
      await ensureProjectForWorkspace(ws);
      renderConvList();
    } catch {}
    syncModeUI();
    if (!state.messages.length) renderMessages();
  }

  async function browseWsPath(pathStr) {
    const dirBox = $("ws-dir-list");
    const drvBox = $("ws-drives-row");
    if (!dirBox) return;
    dirBox.innerHTML = '<div style="padding:10px;font-size:12.5px;color:var(--ink-muted);">正在读取目录…</div>';
    try {
      const q = encodeURIComponent(pathStr || "");
      const res = await api(`/api/fs/list?path=${q}`);
      if (res.path && $("ws-path-input")) $("ws-path-input").value = res.path;
      if (drvBox && Array.isArray(res.drives)) {
        drvBox.innerHTML = "";
        res.drives.forEach((d) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "ws-chip";
          b.textContent = d;
          b.onclick = () => browseWsPath(d);
          drvBox.appendChild(b);
        });
      }
      dirBox.innerHTML = "";
      if (res.parent) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "ws-dir-item";
        up.textContent = "📁 .. (上一级)";
        up.onclick = () => browseWsPath(res.parent);
        dirBox.appendChild(up);
      }
      (res.dirs || []).forEach((name) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "ws-dir-item";
        item.textContent = `📁 ${name}`;
        const sep = res.path.endsWith("\\") ? "" : "\\";
        item.onclick = () => browseWsPath(`${res.path}${sep}${name}`);
        dirBox.appendChild(item);
      });
      if (!res.dirs || !res.dirs.length) {
        const empty = document.createElement("div");
        empty.style.cssText = "padding:10px;font-size:12px;color:var(--ink-muted);";
        empty.textContent = res.error || "该目录下无子文件夹";
        dirBox.appendChild(empty);
      }
    } catch (err) {
      dirBox.innerHTML = `<div style="padding:10px;font-size:12.5px;color:#dc2626;">${escapeHtml(err.message)}</div>`;
    }
  }

  function openWorkspaceModal(opts = {}) {
    wsModalCallback = typeof opts.onPick === "function" ? opts.onPick : null;
    const m = $("workspace-modal");
    if (!m) return;
    const recWrap = $("ws-recent-wrap");
    const recList = $("ws-recent-list");
    if (recWrap && recList) {
      recList.innerHTML = "";
      if (state.recentWorkspaces.length) {
        recWrap.classList.remove("hidden");
        state.recentWorkspaces.forEach((p) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "ws-chip";
          chip.textContent = p;
          chip.onclick = async () => {
            m.classList.add("hidden");
            if (wsModalCallback) {
              const cb = wsModalCallback;
              wsModalCallback = null;
              await cb(p);
            } else {
              await saveWorkspaceChoice(p);
            }
          };
          recList.appendChild(chip);
        });
      } else {
        recWrap.classList.add("hidden");
      }
    }
    m.classList.remove("hidden");
    browseWsPath(state.workspace || "");
  }

  if ($("mode-pill")) {
    $("mode-pill").onclick = () => {
      if (state.mode === "agent") {
        if (!state.messages.length) {
          state.mode = "chat";
          localStorage.setItem("lc_mode", "chat");
          syncModeUI();
          renderMessages();
        } else {
          openWorkspaceModal();
        }
      } else if (!state.messages.length) {
        state.mode = "agent";
        localStorage.setItem("lc_mode", "agent");
        syncModeUI();
        renderMessages();
        if (!state.workspace) openWorkspaceModal();
      }
    };
  }
  if ($("ws-close")) $("ws-close").onclick = () => { wsModalCallback = null; $("workspace-modal").classList.add("hidden"); };
  if ($("ws-cancel-btn")) $("ws-cancel-btn").onclick = () => { wsModalCallback = null; $("workspace-modal").classList.add("hidden"); };
  if ($("ws-go-btn")) $("ws-go-btn").onclick = () => browseWsPath($("ws-path-input").value.trim());
  if ($("ws-select-btn")) {
    $("ws-select-btn").onclick = async () => {
      const p = ($("ws-path-input").value || "").trim();
      if (!p) return;
      $("workspace-modal").classList.add("hidden");
      if (wsModalCallback) {
        const cb = wsModalCallback;
        wsModalCallback = null;
        await cb(p);
      } else {
        await saveWorkspaceChoice(p);
      }
    };
  }

  function renderMessages() {
    const box = $("messages");
    box.innerHTML = "";
    if (!state.messages.length) {
      const empty = document.createElement("div");
      empty.id = "empty-state";
      empty.className = "empty-state";
      empty.innerHTML = `
        <p class="empty-kicker">LOCAL INFERENCE · WORKSPACE AGENT IDE</p>
        <h2>选择对话或工作模式</h2>
        <p>普通聊天或挂载 Windows 文件夹作为 AI 本地工作区（支持 pwsh 7、文件读写与权限确认）。</p>
        <div class="mode-cards">
          <button type="button" id="mode-card-chat" class="mode-card${state.mode === "chat" ? " active" : ""}">
            <div class="mode-card-title"><span>对话聊天模式</span><span>💬</span></div>
            <div class="mode-card-desc">轻量纯对话、长上下文记忆与多模态看图，不操作本地文件。</div>
          </button>
          <button type="button" id="mode-card-agent" class="mode-card${state.mode === "agent" ? " active" : ""}">
            <div class="mode-card-title"><span>工作模式（Agent）</span><span>🛠️</span></div>
            <div class="mode-card-desc">挂载 Windows 文件夹为工作区，允许 AI 读写文件与执行 pwsh 7 命令。</div>
          </button>
        </div>
        <div id="mode-ws-bar" class="mode-ws-bar${state.mode === "agent" ? "" : " hidden"}">
          <div class="mode-ws-row">
            <span class="mode-ws-path">${escapeHtml(state.workspace || "尚未选择工作区文件夹")}</span>
            <button type="button" id="pick-ws-btn" class="btn-ctrl primary">${state.workspace ? "更换文件夹" : "选择工作区"}</button>
          </div>
        </div>
      `;
      box.appendChild(empty);
      const cChat = $("mode-card-chat");
      const cAgent = $("mode-card-agent");
      const pBtn = $("pick-ws-btn");
      if (cChat) cChat.onclick = () => {
        state.mode = "chat";
        localStorage.setItem("lc_mode", "chat");
        syncModeUI();
        renderMessages();
      };
      if (cAgent) cAgent.onclick = () => {
        state.mode = "agent";
        localStorage.setItem("lc_mode", "agent");
        syncModeUI();
        renderMessages();
        if (!state.workspace) openWorkspaceModal();
      };
      if (pBtn) pBtn.onclick = openWorkspaceModal;
      updateContextGauge();
      return;
    }
    state.messages.forEach((m, idx) => {
      const built = buildMessageRow(m, idx === state.messages.length - 1);
      box.appendChild(built.row);
    });
    if (state.autoScroll) box.scrollTop = box.scrollHeight;
    updateContextGauge();
  }

  function renderAttachmentBar() {
    const bar = $("composer-attachments");
    if (!bar) return;
    bar.innerHTML = "";
    if (!state.pendingImages.length) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    state.pendingImages.forEach((item, idx) => {
      const chip = document.createElement("div");
      chip.className = "attach-thumb";
      const img = document.createElement("img");
      img.src = item.dataUrl;
      img.alt = item.name || "图片";
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attach-remove";
      rm.title = "移除图片";
      rm.textContent = "×";
      rm.onclick = () => {
        state.pendingImages.splice(idx, 1);
        renderAttachmentBar();
      };
      chip.append(img, rm);
      bar.appendChild(chip);
    });
  }

  async function detectImageMime(file) {
    try {
      const buf = await file.slice(0, 16).arrayBuffer();
      const b = new Uint8Array(buf);
      if (b.length < 4) return null;
      // JPEG: FF D8 FF
      if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
      // PNG: 89 50 4E 47 0D 0A 1A 0A
      if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
      // GIF: 47 49 46 38
      if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
      // WebP: RIFF....WEBP
      if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
      // BMP: 42 4D
      if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
      // ICO: 00 00 01 00
      if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return "image/x-icon";
      // HEIC / AVIF (ISO BMFF): ....ftyp
      if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
        const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
        if (brand.startsWith("avi")) return "image/avif";
        if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
      }
      return null;
    } catch {
      return null;
    }
  }

  function compressImageFile(file, detectedMime) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => {
        let rawUrl = String(reader.result || "");
        if (detectedMime && !rawUrl.startsWith("data:image/")) {
          const comma = rawUrl.indexOf(",");
          if (comma >= 0) rawUrl = `data:${detectedMime};base64,${rawUrl.slice(comma + 1)}`;
        }
        if (file.size <= 600 * 1024) {
          resolve({ dataUrl: rawUrl, name: file.name || "image" });
          return;
        }
        const img = new Image();
        img.onerror = () => resolve({ dataUrl: rawUrl, name: file.name || "image" });
        img.onload = () => {
          const maxSide = 1600;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxSide || h > maxSide) {
            const scale = maxSide / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const outUrl = canvas.toDataURL("image/jpeg", 0.88);
          resolve({ dataUrl: outUrl.length < rawUrl.length ? outUrl : rawUrl, name: file.name || "image" });
        };
        img.src = rawUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    let hasInvalid = false;
    for (const f of files) {
      if (state.pendingImages.length >= 6) break;
      const mime = await detectImageMime(f);
      if (!mime) {
        hasInvalid = true;
        continue;
      }
      try {
        const item = await compressImageFile(f, mime);
        state.pendingImages.push(item);
      } catch {
        hasInvalid = true;
      }
    }
    if (hasInvalid) showNoticeToast("无效文件");
    renderAttachmentBar();
  }

  function createLiveStreamContext(box) {
    const assistantMsg = { role: "assistant", model: state.selectedModel, content: "", reasoning: "", sections: [], _expanded: {}, _manualExpanded: {}, statusText: "正在连接本机模型…", meta: {} };
    state.messages.push(assistantMsg);
    state.streaming = true;
    if ($("attach-btn")) $("attach-btn").disabled = true;
    const ICON_SEND = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>';
    const ICON_STOP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
    const sBtn = $("send-btn");
    sBtn.classList.add("is-stop");
    sBtn.title = "停止生成";
    sBtn.innerHTML = ICON_STOP;

    const assistantRow = buildMessageRow(assistantMsg, true);
    box.appendChild(assistantRow.row);
    if (state.autoScroll) box.scrollTop = box.scrollHeight;

    let tStart = performance.now();
    // tFirstToken 只表示"首个真正正文/推理 token 到达"，绝不能被工具调用阶段污染。
    // 以前 tool_delta / gen_tick 也会设置它，工具执行几十秒后 live_tps 会被
    // 算成接近 0。工具阶段用独立的 toolRunning 标记，不进入生成速度计算。
    let tFirstToken = null;
    let toolRunning = false;
    let deltaChunks = 0;
    let hasServerTimings = false;
    assistantMsg._onConfirmResume = (pausedMs) => {
      tStart += pausedMs;
      if (tFirstToken !== null) tFirstToken += pausedMs;
    };
    const approxTokenCount = (s) => {
      if (!s) return 0;
      const cjk = (s.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
      const other = s.length - cjk;
      return Math.max(1, Math.round(cjk * 1.15 + other / 3.4));
    };
    let baseStatusText = "正在连接本机模型…";
    let renderPending = false;
    const scheduleRender = () => {
      if (renderPending) return;
      renderPending = true;
      requestAnimationFrame(() => {
        renderPending = false;
        assistantRow.updateContent();
        if (state.autoScroll) box.scrollTop = box.scrollHeight;
      });
    };
    const liveTicker = setInterval(() => {
      if (!state.streaming || assistantMsg._confirmPausedAt) return;
      assistantRow.syncToolTimers();
      const elapsedMs = performance.now() - tStart;
      // 工具执行/等待期间不算生成速度：这段时间模型没有在产出正文 token，
      // 把它算进 genMs 会严重拉低 tok/s。
      if (toolRunning || tFirstToken === null) {
        if (baseStatusText) {
          const secStr = (elapsedMs / 1000).toFixed(1);
          assistantRow.setStatus(`${baseStatusText.replace(/…$/, "")} · ${secStr}s…`);
        }
        if (tFirstToken === null) {
          assistantMsg.meta = { ...assistantMsg.meta, live_ms: elapsedMs };
          assistantRow.syncTelemetry(assistantMsg.meta);
        }
        return;
      }
      if (!hasServerTimings) {
        const genMs = Math.max(50, performance.now() - tFirstToken);
        assistantMsg.meta = {
          ...assistantMsg.meta,
          live_tok: deltaChunks,
          live_ms: genMs,
          live_tps: (deltaChunks / (genMs / 1000)).toFixed(2),
        };
        assistantRow.syncTelemetry(assistantMsg.meta);
      }
    }, 200);

    let streamDone = false;
    const handleStreamEvent = (ev) => {
      if (ev.type === "meta") {
        state.currentConvId = ev.conv_id;
        state.currentReqId = ev.req_id;
        // 用服务端时间校准本轮用户消息与助手开始时间，保证时间戳前后一致
        const prevUser = [...state.messages].reverse().find((x) => x.role === "user");
        if (prevUser && ev.user_sent_at) {
          prevUser.created_at = Number(ev.user_sent_at);
          prevUser.meta = { ...(prevUser.meta || {}), user_sent_at: Number(ev.user_sent_at) };
        }
        if (ev.agent_started_at) assistantMsg.meta = { ...assistantMsg.meta, started_at: Number(ev.agent_started_at) };
        if (ev.user_sent_at) assistantMsg.meta = { ...assistantMsg.meta, user_sent_at: Number(ev.user_sent_at) };
        if (ev.conv_id) {
          localStorage.setItem("lc_conv_id", ev.conv_id);
          state.runningConvIds.add(ev.conv_id);
          renderConvList();
        }
      } else if (ev.type === "status") {
        baseStatusText = ev.text || "";
        const secStr = ((performance.now() - tStart) / 1000).toFixed(1);
        assistantRow.setStatus(baseStatusText ? `${baseStatusText.replace(/…$/, "")} · ${secStr}s…` : "");
      } else if (ev.type === "timings") {
        hasServerTimings = true;
        if (tFirstToken === null) tFirstToken = performance.now();
        assistantMsg.meta = {
          ...assistantMsg.meta,
          live_tps: Number(ev.live_tps || 0).toFixed(2),
          live_tok: ev.predicted_n ?? assistantMsg.meta.live_tok,
          live_ms: ev.predicted_ms ?? assistantMsg.meta.live_ms,
          prompt_n: ev.prompt_n ?? assistantMsg.meta.prompt_n,
          cache_n: ev.cache_n ?? assistantMsg.meta.cache_n,
          ctx_used: ev.ctx_used ?? assistantMsg.meta.ctx_used,
        };
        assistantRow.syncTelemetry(assistantMsg.meta);
        updateContextGauge();
      } else if (ev.type === "compaction") {
        // 压缩是一条事件：像工具调用一样出现在过程块里，可展开看摘要与压缩前原文
        assistantMsg.sections.push({
          type: "compaction",
          kind: ev.kind || "auto",
          trigger: ev.trigger || "context",
          dropped: ev.dropped,
          kept: ev.kept,
          summary: ev.summary || "",
          archive: ev.archive || [],
          at: Math.floor(Date.now() / 1000),
        });
        assistantRow.updateContent();
        if (state.autoScroll) box.scrollTop = box.scrollHeight;
      } else if (ev.type === "gen_tick") {
        // gen_tick 表示模型在生成工具调用参数，不是正文 token。
        // 不计入 deltaChunks、也不设置 tFirstToken，否则工具轮会把生成速度算歪。
        // 服务端 timings 事件里仍带真实 predicted_n，最终值不受影响。
      } else if (ev.type === "skill_inject") {
        assistantMsg.sections.push({
          type: "skill",
          skills: ev.skills || [],
          reinjected: Boolean(ev.reinjected),
        });
        assistantRow.updateContent();
      } else if (ev.type === "promote_thinking") {
        // Qwen4 会「正文 → 思考 → 正文」交替输出。以前这里把上一段正文整块
        // 摘掉并入 reasoning，等于把真实回答吞进思考，前端看起来只剩思考。
        // 现在只在后端明确将该段标记为 thinking 时（ev.scope === "reasoning"）
        // 才做提升，否则保留原文，让交替输出按顺序显示。
        const secs = assistantMsg.sections;
        if (ev.scope === "reasoning" && secs.length && secs[secs.length - 1].type === "text") {
          const txtSec = secs.pop();
          if (txtSec.content) {
            assistantMsg.reasoning += txtSec.content;
            if (secs.length && secs[secs.length - 1].type === "reasoning") {
              secs[secs.length - 1].content += "\n" + txtSec.content;
            } else {
              secs.push({ type: "reasoning", content: txtSec.content });
            }
          }
          assistantMsg.content = "";
          assistantMsg._thinkEnd = null;
          assistantRow.updateContent();
        }
      } else if (ev.type === "tool_confirm_req") {
        assistantMsg._confirmPausedAt = Date.now();
        assistantMsg.sections.push({
          type: "tool_confirm",
          confirm_id: ev.confirm_id || "",
          tool: ev.tool || "",
          args: ev.args || {},
          decided: null,
        });
        assistantRow.updateContent();
        if (state.autoScroll) box.scrollTop = box.scrollHeight;
      } else if (ev.type === "tool_delta") {
        // 工具调用参数生成阶段：标记 toolRunning，不碰 tFirstToken / deltaChunks
        toolRunning = true;
        const tcId = ev.tool_call_id || "";
        let idx = -1;
        for (let i = assistantMsg.sections.length - 1; i >= 0; i--) {
          const s = assistantMsg.sections[i];
          if (s.type === "tool_call" && s.tool_call_id === tcId) {
            idx = i;
            break;
          }
        }
        if (idx === -1) {
          idx = assistantMsg.sections.length;
          assistantMsg.sections.push({
            type: "tool_call",
            tool_call_id: tcId,
            name: ev.name || "",
            args: ev.args || "",
            status: "streaming_args",
            pending: true,
          });
        } else {
          const s = assistantMsg.sections[idx];
          if (ev.name) s.name = ev.name;
          if (ev.args !== undefined) s.args = ev.args;
          s.status = "streaming_args";
          s.pending = true;
        }
        if (!assistantMsg._manualExpanded[idx]) assistantMsg._expanded[idx] = true;
        scheduleRender();
      } else if (ev.type === "tool_start") {
        toolRunning = true;
        if (!assistantMsg._thinkStart) assistantMsg._thinkStart = Date.now();
        assistantMsg._thinkEnd = null;
        const tcId = ev.tool_call_id || "";
        let idx = -1;
        for (let i = assistantMsg.sections.length - 1; i >= 0; i--) {
          const s = assistantMsg.sections[i];
          if (s.type === "tool_call" && s.tool_call_id === tcId) {
            idx = i;
            break;
          }
        }
        if (idx !== -1) {
          const s = assistantMsg.sections[idx];
          s.name = ev.name || s.name;
          s.args = ev.args || s.args;
          s.started_at = ev.started_at || Date.now();
          s.status = "running";
          s.pending = true;
        } else {
          idx = assistantMsg.sections.length;
          assistantMsg.sections.push({
            type: "tool_call",
            tool_call_id: tcId,
            name: ev.name || "",
            args: ev.args || "",
            started_at: ev.started_at || Date.now(),
            status: "running",
            pending: true,
          });
        }
        assistantRow.updateContent();
        if (state.autoScroll) box.scrollTop = box.scrollHeight;
      } else if (ev.type === "tool_end") {
        for (let i = assistantMsg.sections.length - 1; i >= 0; i--) {
          const s = assistantMsg.sections[i];
          if (s.type === "tool_call" && s.tool_call_id === ev.tool_call_id) {
            s.result = ev.result || "";
            s.error = Boolean(ev.error);
            s.ended_at = ev.ended_at || Date.now();
            s.status = s.error ? "error" : "done";
            s.pending = false;
            if (!assistantMsg._manualExpanded[i] && !state.autoExpandTools) {
              assistantMsg._expanded[i] = false;
            }
            break;
          }
        }
        // 工具执行结束：清除工具标记，并把首 token 时间重置，
        // 让工具之后的新一轮正文从"真正开始输出"重新计时。
        const anyPending = assistantMsg.sections.some(
          (s) => s.type === "tool_call" && s.pending
        );
        if (!anyPending) {
          toolRunning = false;
          tFirstToken = null;
        }
        assistantRow.updateContent();
        if (state.autoScroll) box.scrollTop = box.scrollHeight;
      } else if (ev.type === "delta") {
        if (tFirstToken === null) tFirstToken = performance.now();
        if (ev.reasoning) {
          if (!assistantMsg._thinkStart) assistantMsg._thinkStart = Date.now();
          assistantMsg._thinkEnd = null;
          assistantMsg.reasoning += ev.reasoning;
          const secs = assistantMsg.sections;
          if (secs.length && secs[secs.length - 1].type === "reasoning") {
            secs[secs.length - 1].content += ev.reasoning;
          } else {
            secs.push({ type: "reasoning", content: ev.reasoning });
          }
          if (!assistantMsg.content) {
            baseStatusText = "正在思考";
            assistantRow.setStatus("正在思考…");
          }
        }
        if (ev.content) {
          if (assistantMsg._thinkStart && !assistantMsg._thinkEnd) assistantMsg._thinkEnd = Date.now();
          assistantMsg.content += ev.content;
          const secs = assistantMsg.sections;
          if (secs.length && secs[secs.length - 1].type === "text") {
            secs[secs.length - 1].content += ev.content;
          } else {
            secs.push({ type: "text", content: ev.content });
          }
          baseStatusText = "";
          assistantRow.setStatus("");
        }
        deltaChunks += approxTokenCount(ev.content || "") + approxTokenCount(ev.reasoning || "");
        if (!hasServerTimings) {
          const genMs = Math.max(50, performance.now() - tFirstToken);
          assistantMsg.meta = {
            ...assistantMsg.meta,
            live_tok: deltaChunks,
            live_ms: genMs,
            live_tps: (deltaChunks / (genMs / 1000)).toFixed(2),
          };
        }
        scheduleRender();
      } else if (ev.type === "done") {
        assistantMsg.meta = ev.meta || {};
        if (state.mode === "agent" && assistantMsg.content) {
          const tail = assistantMsg.content.trim().slice(-120);
          if (/[:：…]$|\.\.\.$|(?:接下来|让我|我来|我将|下一步|继续|先查看|先检查)/.test(tail)) {
            assistantMsg._unfinishedHint = true;
          }
        }
        streamDone = true;
      } else if (ev.type === "error") {
        assistantMsg.error = ev.error || "未知错误";
        assistantRow.updateContent();
        streamDone = true;
      }
    };

    const cleanup = () => {
      if (!assistantMsg.content && !assistantMsg.reasoning && !assistantMsg.error && (!assistantMsg.sections || !assistantMsg.sections.length)) {
        assistantMsg.error = "未收到模型响应，请检查本机模型或网络连接。";
      }
      clearInterval(liveTicker);
      if (state.currentConvId) state.runningConvIds.delete(state.currentConvId);
      state.streaming = false;
      state.currentReqId = null;
      if ($("attach-btn")) $("attach-btn").disabled = false;
      assistantRow.setStatus("");
      sBtn.classList.remove("is-stop");
      sBtn.title = "发送";
      sBtn.innerHTML = ICON_SEND;
      syncTopWarning();
      assistantRow.updateContent();
      if (state.autoScroll) box.scrollTop = box.scrollHeight;
      updateContextGauge();
    };

    return {
      assistantMsg,
      assistantRow,
      handleStreamEvent,
      cleanup,
      // 不发"未收到模型响应"的兜底错误：用于 409 接管等主动放弃本流的场景
      cleanupQuiet: () => {
        clearInterval(liveTicker);
        if (state.currentConvId) state.runningConvIds.delete(state.currentConvId);
        state.streaming = false;
        state.currentReqId = null;
        if ($("attach-btn")) $("attach-btn").disabled = false;
        sBtn.classList.remove("is-stop");
        sBtn.title = "发送";
        sBtn.innerHTML = ICON_SEND;
        syncTopWarning();
        updateContextGauge();
      },
      isDone: () => streamDone,
      setDone: () => { streamDone = true; },
      setStatus: (t) => { baseStatusText = t; assistantRow.setStatus(t); },
    };
  }

  async function attachToRunningJob(cid, jobId, startOffset = 0) {
    const box = $("messages");
    if (!box || state.streaming) return;
    const ac = new AbortController();
    state.attachAbort = ac;
    state.currentReqId = jobId;
    state.runningConvIds.add(cid);
    renderConvList();
    const ctx = createLiveStreamContext(box);
    ctx.setStatus("正在恢复活跃任务进度…");
    let seen = startOffset;
    try {
      // 兜底：若后端任务卡死（done 永远为 false），不能无限轮询下去。
      // 60 分钟无进展就放弃接管，并把状态交还给用户，避免页面一直转圈。
      const attachDeadline = Date.now() + 60 * 60 * 1000;
      let lastProgressAt = Date.now();
      let lastSeen = -1;
      while (!ctx.isDone() && !ac.signal.aborted && state.currentConvId === cid) {
        if (Date.now() > attachDeadline) {
          ctx.setStatus("任务长时间无进展，已停止跟随；可稍后刷新查看结果");
          break;
        }
        try {
          const jr = await api(`/api/chat/job/${jobId}?offset=${seen}`);
          if (Array.isArray(jr.events)) {
            for (const ev of jr.events) {
              seen += 1;
              ctx.handleStreamEvent(ev);
            }
          }
          if (jr.done) {
            ctx.setDone();
            break;
          }
          // 30 分钟完全没有任何新事件 -> 认为卡死，停止跟随
          if (seen !== lastSeen) {
            lastSeen = seen;
            lastProgressAt = Date.now();
          } else if (Date.now() - lastProgressAt > 30 * 60 * 1000) {
            ctx.setStatus("长时间无新进展，已停止跟随");
            break;
          }
        } catch (err) {
          if (err && String(err.message || "").includes("404")) break;
        }
        await new Promise((r) => setTimeout(r, 450));
      }
    } finally {
      if (state.attachAbort === ac) state.attachAbort = null;
      ctx.cleanup();
      await loadConversations();
    }
  }

  async function sendMessage(overrideText = null, regenerate = false) {
    if (state.streaming) return;
    if (!state.status.bridge_online || !state.status.llama_running || state.restartingModel) return;
    if (state.mode === "agent" && !state.workspace) {
      showNoticeToast("请先选择工作区文件夹");
      openWorkspaceModal();
      return;
    }
    const text = overrideText !== null ? overrideText : $("prompt-input").value.trim();
    const images = !regenerate && overrideText === null ? state.pendingImages.map((x) => x.dataUrl) : [];
    if (!regenerate && !text && !images.length) return;

    const box = $("messages");
    const empty = $("empty-state");
    if (empty) empty.remove();

    state.autoScroll = true;
    if (!regenerate) {
      $("prompt-input").value = "";
      $("prompt-input").style.height = "auto";
      if (overrideText === null) {
        localStorage.removeItem("lc_draft_text");
        state.pendingImages = [];
        renderAttachmentBar();
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const uMsg = { role: "user", content: text, created_at: nowSec, meta: images.length ? { images, user_sent_at: nowSec } : { user_sent_at: nowSec } };
      state.messages.push(uMsg);
      box.appendChild(buildMessageRow(uMsg, false).row);
    } else if (state.messages.length && state.messages[state.messages.length - 1].role === "assistant") {
      state.messages.pop();
      if (box.lastElementChild) box.lastElementChild.remove();
    }

    const ctx = createLiveStreamContext(box);

    try {
      const res = await fetch("/api/chat/stream", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conv_id: state.currentConvId,
          message: text,
          images,
          model: state.selectedModel,
          reasoning_effort: EFFORTS[state.reasoningIdx] || "low",
          temperature: state.temperature,
          max_tokens: state.maxTokens,
          top_p: state.topP,
          min_p: state.minP,
          repeat_penalty: state.repeatPenalty,
          system_prompt: state.systemPrompt,
          skill_id: state.skillId,
          skill_ids: state.skillIds,
          web_search: state.webSearch,
          mode: state.mode,
          workspace: state.workspace,
          project_id: state.currentProjectId,
          perm_mode: state.permMode,
          regenerate,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        // 409 = 单 slot 模型正忙。不再抛成通用错误，而是接管到已经在跑的任务，
        // 让用户直接看到当前进度，而不是"失败"。
        if (res.status === 409 && err.active_job_id) {
          showNoticeToast("该对话已有任务在跑，正在接管进度…");
          state.messages.pop();
          if (box.lastElementChild) box.lastElementChild.remove();
          ctx.cleanupQuiet && ctx.cleanupQuiet();
          if (err.active_conv_id && err.active_conv_id !== state.currentConvId) {
            await selectConversation(err.active_conv_id).catch(() => {});
          }
          await attachToRunningJob(err.active_conv_id || state.currentConvId, err.active_job_id);
          return;
        }
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      let seenEvents = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop() || "";
          for (const part of parts) {
            if (!part.startsWith("data: ")) continue;
            seenEvents += 1;
            ctx.handleStreamEvent(JSON.parse(part.slice(6)));
          }
        }
      } catch (streamErr) {
        if (!state.currentReqId || ctx.isDone()) throw streamErr;
        ctx.setStatus("网络断开，等待恢复同步…");
        const deadline = Date.now() + 180000;
        while (!ctx.isDone() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1200));
          try {
            const jr = await api(`/api/chat/job/${state.currentReqId}?offset=${seenEvents}`);
            if (Array.isArray(jr.events)) {
              for (const ev of jr.events) {
                seenEvents += 1;
                ctx.handleStreamEvent(ev);
              }
            }
            if (jr.done) {
              ctx.setDone();
              break;
            }
          } catch {}
        }
        if (!ctx.isDone()) throw streamErr;
      }
    } catch (err) {
      ctx.assistantMsg.error = err.message || "请求失败";
      ctx.assistantRow.updateContent();
    } finally {
      ctx.cleanup();
      await loadConversations();
      if (regenerate && state.currentConvId) {
        await selectConversation(state.currentConvId).catch(() => {});
      }
      if (state.messages.length === 2) {
        setTimeout(() => loadConversations().catch(() => {}), 2600);
      }
    }
  }

  $("send-btn").onclick = async () => {
    if (state.streaming) {
      // 停止任务：若前端没记住 req_id，先从服务端取，避免"点了没反应"
      let reqId = state.currentReqId;
      if (!reqId && state.currentConvId) {
        try {
          const d = await api(`/api/conversations/${state.currentConvId}/messages`);
          if (d && d.active_job_id) reqId = String(d.active_job_id);
        } catch {}
      }
      if (reqId) {
        showNoticeToast("正在停止任务…");
        await api("/api/chat/cancel", { method: "POST", body: JSON.stringify({ req_id: reqId }) }).catch(() => {});
        state.currentReqId = reqId;
      } else {
        showNoticeToast("未找到正在运行的任务");
      }
      // 立即反馈：把按钮切回可发送，稍后 syncRunningJobState 会按服务端真实状态校准
      state.streaming = false;
      state.currentReqId = null;
      const sBtn = $("send-btn");
      if (sBtn) {
        sBtn.classList.remove("is-stop");
        sBtn.title = "发送";
        sBtn.disabled = false;
      }
    } else {
      sendMessage();
    }
  };

  if ($("attach-btn") && $("image-file-input")) {
    let draftCtx = state.ctxSize;
    let draftVision = state.visionEnabled;
    let lpTimer = null;
    let lpFired = false;

    const renderAttachWsList = () => {
      const box = $("attach-ws-list");
      if (!box) return;
      box.innerHTML = "";
      const proj = getActiveProject();
      const wss = proj ? (proj.workspaces || []) : (state.workspace ? [state.workspace] : []);
      if (!wss.length) {
        box.innerHTML = '<div class="setting-hint">未绑定工作区文件夹</div>';
        return;
      }
      wss.forEach((w, idx) => {
        const row = document.createElement("div");
        row.className = "attach-ws-item";
        const span = document.createElement("span");
        span.className = "attach-ws-path";
        span.textContent = (idx === 0 ? "[主] " : "") + w;
        span.title = w;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "mini-text-btn danger";
        rm.textContent = "×";
        rm.title = "移除此工作区";
        rm.onclick = async () => {
          if (proj) {
            const next = (proj.workspaces || []).filter((_, i) => i !== idx);
            await api(`/api/projects/${proj.id}`, {
              method: "PATCH",
              body: JSON.stringify({ workspaces: next }),
            });
            await loadProjects();
            state.workspace = next[0] || "";
            localStorage.setItem("lc_workspace", state.workspace);
            syncModeUI();
            renderAttachWsList();
          } else {
            state.workspace = "";
            localStorage.setItem("lc_workspace", "");
            renderAttachWsList();
          }
        };
        row.append(span, rm);
        box.appendChild(row);
      });
    };

    const syncPopoverUI = () => {
      document.querySelectorAll("#attach-ctx-seg .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.ctx === draftCtx);
      });
      if ($("vision-popover-toggle")) $("vision-popover-toggle").checked = draftVision;
      renderAttachWsList();
    };

    if ($("attach-ws-add-btn")) {
      $("attach-ws-add-btn").onclick = () => {
        setAttachPopover(false);
        openWorkspaceModal({
          onPick: async (wsPath) => {
            let proj = getActiveProject();
            if (!proj) {
              proj = await ensureProjectForWorkspace(wsPath);
            } else {
              const next = [...(proj.workspaces || [])];
              if (!next.some((w) => normWs(w) === normWs(wsPath))) {
                next.push(wsPath);
                await api(`/api/projects/${proj.id}`, {
                  method: "PATCH",
                  body: JSON.stringify({ workspaces: next }),
                });
                await loadProjects();
              }
            }
            if (!state.workspace) {
              state.workspace = wsPath;
              localStorage.setItem("lc_workspace", wsPath);
            }
            state.mode = "agent";
            localStorage.setItem("lc_mode", "agent");
            syncModeUI();
            renderConvList();
            if (!state.messages.length) renderMessages();
          },
        });
      };
    }

    const openAttachPopover = () => {
      setEffortMenu(false);
      setCtxPanel(false);
      draftCtx = state.ctxSize;
      draftVision = state.visionEnabled;
      syncPopoverUI();
      setAttachPopover(true);
    };

    document.querySelectorAll("#attach-ctx-seg .seg-btn").forEach((b) => {
      b.onclick = () => {
        draftCtx = b.dataset.ctx;
        syncPopoverUI();
      };
    });
    if ($("vision-popover-toggle")) {
      $("vision-popover-toggle").onchange = (e) => {
        draftVision = Boolean(e.target.checked);
      };
    }
    if ($("attach-cfg-cancel")) {
      $("attach-cfg-cancel").onclick = () => setAttachPopover(false);
    }
    if ($("attach-cfg-confirm")) {
      $("attach-cfg-confirm").onclick = async () => {
        setAttachPopover(false);
        await applyModelConfig(draftCtx, draftVision);
      };
    }

    const clearLp = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
    };

    $("attach-btn").addEventListener("pointerdown", (e) => {
      if (e.button === 2) return;
      lpFired = false;
      clearLp();
      lpTimer = setTimeout(() => {
        lpFired = true;
        openAttachPopover();
      }, 450);
    });
    $("attach-btn").addEventListener("pointerup", clearLp);
    $("attach-btn").addEventListener("pointerleave", clearLp);
    $("attach-btn").addEventListener("pointercancel", clearLp);
    $("attach-btn").addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearLp();
      lpFired = true;
      openAttachPopover();
    });

    $("attach-btn").onclick = async (e) => {
      e.stopPropagation();
      if (lpFired) {
        lpFired = false;
        return;
      }
      if (state.streaming) return;
      if (state.visionEnabled) {
        $("image-file-input").click();
      } else {
        const ok = await showConfirmModal(
          "开启多模态模式",
          "当前处于纯文本模式，是否开启多模态看图模式？（开启后若模型正在运行将自动重启模型服务）",
          "确认开启"
        );
        if (ok) {
          await applyModelConfig(state.ctxSize, true);
        }
      }
    };
    $("image-file-input").addEventListener("change", async (e) => {
      await addImageFiles(e.target.files);
      e.target.value = "";
    });
  }

  $("prompt-input").addEventListener("paste", async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const imgFiles = [];
    for (const it of items) {
      if (it.kind === "file" && it.type && it.type.startsWith("image/")) {
        const f = it.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length) {
      e.preventDefault();
      await addImageFiles(imgFiles);
    }
  });

  const composerBox = document.querySelector(".composer-box");
  if (composerBox) {
    composerBox.addEventListener("dragover", (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
        e.preventDefault();
      }
    });
    composerBox.addEventListener("drop", async (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        e.preventDefault();
        await addImageFiles(e.dataTransfer.files);
      }
    });
  }

  const savedDraft = localStorage.getItem("lc_draft_text");
  if (savedDraft) {
    const el = $("prompt-input");
    el.value = savedDraft;
    el.style.height = "auto";
    el.style.height = Math.min(180, el.scrollHeight) + "px";
  }

  $("prompt-input").addEventListener("input", () => {
    const el = $("prompt-input");
    localStorage.setItem("lc_draft_text", el.value);
    el.style.height = "auto";
    el.style.height = Math.min(180, el.scrollHeight) + "px";
  });

  const isTouchInput = () =>
    window.matchMedia("(pointer: coarse)").matches || (navigator.maxTouchPoints > 0 && window.innerWidth <= 900);
  function syncInputPlaceholder() {
    $("prompt-input").placeholder = isTouchInput() ? "输入消息…" : "输入消息…（Enter 发送，Shift+Enter 换行）";
  }
  syncInputPlaceholder();
  window.addEventListener("resize", syncInputPlaceholder);

  $("prompt-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !isTouchInput()) {
      e.preventDefault();
      sendMessage();
    }
  });

  if ($("mcp-import-btn") && $("mcp-zip-input")) {
    $("mcp-import-btn").onclick = () => $("mcp-zip-input").click();
    $("mcp-zip-input").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      $("mcp-import-msg").textContent = "正在安装 MCP 压缩包…";
      const r = new FileReader();
      r.onload = async () => {
        const b64 = String(r.result || "").split(",", 2)[1] || "";
        try {
          const res = await api("/api/mcp/import", { method: "POST", body: JSON.stringify({ filename: f.name, zip_b64: b64 }) });
          $("mcp-import-msg").textContent = `已安装: ${(res.added || []).join(", ")}（重启模型后生效）`;
        } catch (err) {
          $("mcp-import-msg").textContent = err.message || "安装失败";
        }
      };
      r.readAsDataURL(f);
    });
  }

  if ($("skill-import-btn") && $("skill-import-input")) {
    $("skill-import-btn").onclick = () => $("skill-import-input").click();
    $("skill-import-input").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      $("skill-import-msg").textContent = "正在导入 Skill…";
      const r = new FileReader();
      r.onload = async () => {
        const b64 = String(r.result || "").split(",", 2)[1] || "";
        try {
          const res = await api("/api/skills/import", { method: "POST", body: JSON.stringify({ filename: f.name, content_b64: b64 }) });
          $("skill-import-msg").textContent = `成功导入 ${res.imported || 1} 个 Skill`;
          await loadSkills();
        } catch (err) {
          $("skill-import-msg").textContent = err.message || "导入失败";
        }
      };
      r.readAsDataURL(f);
    });
  }

  async function bootApp() {
    await Promise.all([loadConversations(), refreshStatus(), loadSkills()]);
    const savedCid = localStorage.getItem("lc_conv_id");
    const target = (savedCid && state.conversations.find((c) => c.id === savedCid)) || state.conversations.find((c) => c.running);
    if (target) {
      await selectConversation(target.id).catch(() => {});
    }
    setInterval(refreshStatus, 8000);
  }

  (async () => {
    try {
      await api("/api/auth/me");
      showApp();
      await bootApp();
    } catch {
      showLogin();
    }
  })();
})();
