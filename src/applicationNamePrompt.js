export function chooseApplicationName(name, { question, prompt, keepOnDecline }, dialogs = window) {
  if (!dialogs.confirm(question)) return keepOnDecline ? name : null;
  const replacement = dialogs.prompt(prompt, name);
  if (replacement === null) return null;
  const trimmed = replacement.trim();
  if (!trimmed || trimmed.length > 100) throw new Error("Application name must be 1–100 characters; no changes were made.");
  return trimmed;
}
