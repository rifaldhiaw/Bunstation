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
      } catch {
        button.textContent = "Copy failed";
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        button.textContent = idleLabel;
      }, 1800);
    })();
  });
}

const consoleEl = document.querySelector("[data-console]");

if (consoleEl) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const logEl = consoleEl.querySelector("[data-log]");
  const commitBtn = consoleEl.querySelector('[data-action="commit"]');
  const promoteBtn = consoleEl.querySelector('[data-action="promote"]');
  const rollbackBtn = consoleEl.querySelector('[data-action="rollback"]');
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

  function appendLog(tag, text, kind) {
    const line = document.createElement("p");
    line.className = kind ? "log log--" + kind : "log";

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
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setLane(name, sha, status) {
    const lane = lanes[name];
    lane.dataset.status = status;
    lane.querySelector("[data-sha]").textContent = sha;
    lane.querySelector("[data-state]").textContent =
      status === "building" ? "Building" : "Live";
  }

  function render() {
    commitBtn.disabled = state.building;
    commitBtn.textContent = state.building ? "Building…" : "Push a commit";
    promoteBtn.disabled = state.building || state.staging === state.production;
    rollbackBtn.disabled = state.building || state.history.length === 0;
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

  function pushCommit() {
    if (state.building) return;
    const sha = commits[nextCommit % commits.length];
    nextCommit += 1;

    state.building = true;
    setLane("staging", sha, "building");
    render();

    const buildLines = [
      ["[build]", "bun compile --no-compile-runtime", ""],
      ["[build]", "app.aot ~600 KB, no runtime bundled", ""],
    ];

    const finish = () => {
      appendLog("[stage]", "health /health 200, live on 127.0.0.1:20000", "ok");
      state.staging = sha;
      state.building = false;
      setLane("staging", sha, "live");
      flash("staging");
      render();
    };

    appendLog("[push]", "main " + sha + " · rifaldhiaw/notes");

    if (reduceMotion.matches) {
      for (const [tag, text, kind] of buildLines) appendLog(tag, text, kind);
      finish();
      return;
    }

    window.setTimeout(() => appendLog(buildLines[0][0], buildLines[0][1]), 420);
    window.setTimeout(() => appendLog(buildLines[1][0], buildLines[1][1]), 840);
    window.setTimeout(finish, 1260);
  }

  commitBtn.addEventListener("click", pushCommit);
  promoteBtn.addEventListener("click", promote);
  rollbackBtn.addEventListener("click", rollback);

  render();
}
