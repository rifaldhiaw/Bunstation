const copyButtons = document.querySelectorAll("[data-copy]");

for (const button of copyButtons) {
  const value = button.getAttribute("data-copy");
  if (!value) continue;
  const idleLabel = button.textContent.trim();
  let timer = null;

  button.addEventListener("click", () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(value);
        button.textContent = "Copied";
        button.classList.add("is-copied");
      } catch {
        button.textContent = "Copy failed";
        button.classList.remove("is-copied");
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        button.textContent = idleLabel;
        button.classList.remove("is-copied");
      }, 1800);
    })();
  });
}

const progressEl = document.querySelector("[data-progress]");

if (progressEl) {
  let ticking = false;

  const updateProgress = () => {
    const root = document.documentElement;
    const max = root.scrollHeight - window.innerHeight;
    const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    progressEl.style.transform = `scaleX(${ratio})`;
    ticking = false;
  };

  const queueProgress = () => {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(updateProgress);
  };

  window.addEventListener("scroll", queueProgress, { passive: true });
  window.addEventListener("resize", queueProgress, { passive: true });
  updateProgress();
}

function revealOnView(target, threshold = 0.25) {
  if (!target) return;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || !("IntersectionObserver" in window)) {
    target.classList.add("is-lit");
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        target.classList.add("is-lit");
        observer.disconnect();
        return;
      }
    },
    { threshold },
  );
  observer.observe(target);
}

revealOnView(document.querySelector("[data-route]"), 0.3);
revealOnView(document.querySelector("[data-scan]"), 0.15);

const envCheck = document.querySelector("[data-envcheck]");

if (envCheck) {
  const generateBtn = envCheck.querySelector("[data-generate-secret]");
  const secretEl = envCheck.querySelector("[data-env-secret]");
  const secretRow = envCheck.querySelector("[data-env-secret-row]");
  const statusEl = envCheck.querySelector("[data-env-status]");
  const prodCount = envCheck.querySelector("[data-env-prod-count]");
  const noteEl = envCheck.querySelector("[data-env-note]");
  const checkLine = envCheck.querySelector("[data-env-check]");

  function generateSecret() {
    if (!window.crypto?.getRandomValues) {
      return "demo-secret-set-in-the-dashboard-32b";
    }
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return window
      .btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  if (generateBtn && secretEl && secretRow) {
    generateBtn.addEventListener("click", () => {
      const value = generateSecret();
      secretRow.classList.remove("envrow--missing");
      secretRow.classList.add("is-set");
      secretEl.textContent = value;
      secretEl.title = value;
      if (prodCount) prodCount.textContent = "2";
      if (noteEl) {
        noteEl.textContent =
          "2 suggested vars · Staging 0 missing · Production 0 missing.";
      }
      if (statusEl) {
        statusEl.classList.add("is-filled");
        const label = statusEl.querySelector(".status-text");
        if (label) label.textContent = "Template filled";
      }
      if (checkLine) {
        checkLine.classList.add("is-ok");
        checkLine.textContent = "";
        const tag = document.createElement("span");
        tag.className = "log__tag";
        tag.textContent = "[env]";
        checkLine.append(
          tag,
          " env check: all template keys set on production",
        );
      }
      generateBtn.textContent = "Regenerate";
      generateBtn.setAttribute(
        "aria-label",
        "Generate BETTER_AUTH_SECRET again",
      );
    });
  }
}

const flipEl = document.querySelector("[data-flip]");

if (flipEl) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const blueState = flipEl.querySelector(
    '[data-slot="blue"] [data-slot-state]',
  );
  const greenState = flipEl.querySelector(
    '[data-slot="green"] [data-slot-state]',
  );
  const healthEl = flipEl.querySelector("[data-flip-health]");
  let onScreen = false;
  let active = false;
  let phaseTimer = null;
  let cycleTimer = null;
  let glowTimer = null;

  function setColor(slot) {
    flipEl.dataset.active = slot;
    if (blueState) {
      blueState.textContent = slot === "blue" ? "active" : "draining";
    }
    if (greenState) {
      greenState.textContent = slot === "green" ? "active" : "idle";
    }
  }

  function clearTimers() {
    if (phaseTimer !== null) {
      window.clearTimeout(phaseTimer);
      phaseTimer = null;
    }
    if (cycleTimer !== null) {
      window.clearTimeout(cycleTimer);
      cycleTimer = null;
    }
    if (glowTimer !== null) {
      window.clearTimeout(glowTimer);
      glowTimer = null;
    }
    flipEl.classList.remove("is-fresh");
  }

  function stopCycle() {
    clearTimers();
    active = false;
  }

  function runCycle() {
    if (!onScreen) {
      active = false;
      return;
    }
    flipEl.dataset.health = "pending";
    flipEl.classList.remove("is-fresh");
    setColor("blue");
    if (healthEl) healthEl.textContent = "health …";
    phaseTimer = window.setTimeout(() => {
      phaseTimer = null;
      if (!onScreen) {
        active = false;
        return;
      }
      flipEl.dataset.health = "ok";
      if (healthEl) healthEl.textContent = "health 200";
      phaseTimer = window.setTimeout(() => {
        phaseTimer = null;
        if (!onScreen) {
          active = false;
          return;
        }
        setColor("green");
        flipEl.classList.add("is-fresh");
        glowTimer = window.setTimeout(() => {
          glowTimer = null;
          flipEl.classList.remove("is-fresh");
        }, 900);
        cycleTimer = window.setTimeout(() => {
          cycleTimer = null;
          runCycle();
        }, 8000);
      }, 480);
    }, 520);
  }

  function startCycle() {
    if (active || !onScreen) return;
    active = true;
    runCycle();
  }

  if (reduce || !("IntersectionObserver" in window)) {
    setColor("green");
    if (healthEl) healthEl.textContent = "health 200";
  } else {
    flipEl.dataset.health = "pending";
    setColor("blue");
    if (healthEl) healthEl.textContent = "health …";

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          onScreen = entry.isIntersecting;
          if (onScreen) startCycle();
          else stopCycle();
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(flipEl);
  }
}

const consoleEl = document.querySelector("[data-console]");

if (consoleEl) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const logEl = consoleEl.querySelector("[data-log]");
  const commitBtn = consoleEl.querySelector('[data-action="commit"]');
  const promoteBtn = consoleEl.querySelector('[data-action="promote"]');
  const rollbackBtn = consoleEl.querySelector('[data-action="rollback"]');
  const replayBtn = consoleEl.querySelector('[data-action="replay"]');
  const lanes = {
    staging: consoleEl.querySelector('[data-lane="staging"]'),
    production: consoleEl.querySelector('[data-lane="production"]'),
  };

  const commits = ["c41d9e02", "a7f3b901", "e92c4d17", "5b8a0f6e", "f10c2a8b"];
  let nextCommit = 0;

  const state = {
    staging: "8f2a1c04",
    production: "3c91e7aa",
    history: ["7b0e55d1"],
    building: false,
  };

  let buildTimers = [];
  let autoTimer = null;
  let autoStarted = false;

  function cancelAuto() {
    if (autoTimer !== null) {
      window.clearTimeout(autoTimer);
      autoTimer = null;
    }
    autoStarted = true;
  }

  function scheduleBuild(fn, ms) {
    const id = window.setTimeout(() => {
      buildTimers = buildTimers.filter((timer) => timer !== id);
      fn();
    }, ms);
    buildTimers.push(id);
  }

  function stickLogToBottom() {
    logEl.scrollTop = logEl.scrollHeight;
    window.requestAnimationFrame(() => {
      logEl.scrollTop = logEl.scrollHeight;
    });
  }

  function appendLog(tag, text, kind) {
    const line = document.createElement("p");
    line.className = kind ? "log log--" + kind + " log--live" : "log log--live";

    const tagEl = document.createElement("span");
    tagEl.className = "log__tag";
    tagEl.textContent = tag;

    const textEl = document.createElement("span");
    textEl.className = "log__text";
    textEl.textContent = text;

    line.append(tagEl, textEl);
    logEl.append(line);

    while (logEl.children.length > 60) {
      logEl.firstElementChild.remove();
    }
    stickLogToBottom();
  }

  function setLane(name, sha, status) {
    const lane = lanes[name];
    lane.dataset.status = status;
    lane.querySelector("[data-sha]").textContent = sha;
    lane.querySelector("[data-state]").textContent =
      status === "building" ? "Building" : "Live";
  }

  function render() {
    const ready = state.staging !== state.production;
    commitBtn.disabled = state.building;
    commitBtn.textContent = state.building ? "Building…" : "Push a commit";
    promoteBtn.disabled = state.building || !ready;
    promoteBtn.classList.toggle("is-ready", !state.building && ready);
    rollbackBtn.disabled = state.building || state.history.length === 0;
    if (replayBtn) replayBtn.disabled = state.building;
  }

  function flash(name) {
    if (reduceMotion.matches) return;
    const lane = lanes[name];
    lane.classList.remove("is-fresh");
    void lane.offsetWidth;
    lane.classList.add("is-fresh");
    window.setTimeout(() => lane.classList.remove("is-fresh"), 850);
  }

  function promote() {
    if (state.building || state.staging === state.production) return;
    const sha = state.staging;
    state.history.unshift(state.production);
    state.production = sha;
    appendLog("[snap]", "pre-production SQLite snapshot taken");
    appendLog(
      "[promote]",
      "production → " + sha + ", same artifact, no rebuild",
      "key",
    );
    appendLog("[prod]", "/health 200, live on 127.0.0.1:20001", "ok");
    setLane("production", sha, "live");
    flash("production");
    render();
  }

  function rollback() {
    if (state.building || state.history.length === 0) return;
    const target = state.history.shift();
    state.production = target;
    appendLog("[rollback]", "production → " + target + ", no rebuild", "key");
    appendLog("[prod]", "/health 200, live on 127.0.0.1:20001", "ok");
    setLane("production", target, "live");
    flash("production");
    render();
  }

  function pushCommit(isAuto = false) {
    if (state.building) return;
    cancelAuto();
    const sha = commits[nextCommit % commits.length];
    nextCommit += 1;

    state.building = true;
    setLane("staging", sha, "building");
    render();

    if (isAuto) logEl.setAttribute("aria-live", "off");
    appendLog("[push]", "main " + sha + " · rifaldhiaw/notes");

    const lines = [
      [
        "[env]",
        "env template: .env.example suggests BETTER_AUTH_SECRET, BETTER_AUTH_URL",
        "",
      ],
      ["[build]", "release built, runs on the shared Bun", ""],
    ];

    const finish = () => {
      appendLog("[stage]", "health /health 200, live on 127.0.0.1:20000", "ok");
      state.staging = sha;
      state.building = false;
      setLane("staging", sha, "live");
      flash("staging");
      if (isAuto) logEl.setAttribute("aria-live", "polite");
      render();
    };

    if (reduceMotion.matches) {
      for (const [tag, text, kind] of lines) appendLog(tag, text, kind);
      finish();
      return;
    }

    scheduleBuild(() => appendLog(lines[0][0], lines[0][1], lines[0][2]), 420);
    scheduleBuild(() => appendLog(lines[1][0], lines[1][1], lines[1][2]), 780);
    scheduleBuild(finish, 1180);
  }

  function armAutoDemo() {
    if (reduceMotion.matches || autoStarted) return;
    if (!("IntersectionObserver" in window)) {
      autoStarted = true;
      autoTimer = window.setTimeout(() => {
        autoTimer = null;
        pushCommit(true);
      }, 1000);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.disconnect();
          if (autoStarted) return;
          autoStarted = true;
          autoTimer = window.setTimeout(() => {
            autoTimer = null;
            if (!reduceMotion.matches) pushCommit(true);
          }, 1000);
          return;
        }
      },
      { threshold: 0.35 },
    );
    observer.observe(consoleEl);
  }

  commitBtn.addEventListener("click", () => {
    cancelAuto();
    pushCommit();
  });
  promoteBtn.addEventListener("click", () => {
    cancelAuto();
    promote();
  });
  rollbackBtn.addEventListener("click", () => {
    cancelAuto();
    rollback();
  });
  if (replayBtn) {
    replayBtn.addEventListener("click", () => {
      cancelAuto();
      pushCommit();
    });
  }

  render();
  armAutoDemo();
  if (document.fonts && document.fonts.ready) {
    void document.fonts.ready.then(stickLogToBottom);
  }
}
