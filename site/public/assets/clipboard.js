for (const button of document.querySelectorAll("[data-copy-command]")) {
  const command = button.parentElement?.querySelector("[data-install-command]");
  const status = button.parentElement?.querySelector('[role="status"]');
  if (!command || !status) continue;

  const initialLabel = button.getAttribute("aria-label");
  let timeout;
  let attempt = 0;
  button.disabled = false;
  button.addEventListener("click", async () => {
    const current = ++attempt;
    clearTimeout(timeout);
    button.textContent = "Copying";
    button.setAttribute("aria-label", initialLabel.replace("Copy", "Copying"));
    status.textContent = "Copying…";
    status.removeAttribute("data-error");
    try {
      await navigator.clipboard.writeText(command.textContent);
    } catch {
      if (current !== attempt) return;
      button.textContent = "Retry";
      button.setAttribute("aria-label", initialLabel.replace("Copy", "Retry copying"));
      status.setAttribute("data-error", "");
      status.textContent = "Couldn’t copy the command. Copy the selected text or choose Retry.";
      window.getSelection()?.selectAllChildren(command);
      return;
    }
    if (current !== attempt) return;
    button.textContent = "Copied";
    button.setAttribute("aria-label", initialLabel.replace("Copy", "Copied"));
    status.textContent = "Copied to the clipboard.";
    timeout = setTimeout(() => {
      button.textContent = "Copy";
      button.setAttribute("aria-label", initialLabel);
      status.textContent = "";
    }, 2000);
  });
}
