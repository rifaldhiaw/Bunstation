const buttons = document.querySelectorAll("[data-copy]");

for (const button of buttons) {
  const value = button.getAttribute("data-copy");
  if (!value) continue;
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
        button.textContent = "Copy";
      }, 1800);
    })();
  });
}
