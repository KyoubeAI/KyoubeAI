// Loaded in the server process after tsx. A CLI switch changes the real path
// of /usr/local/bin/codex even when its command name stays the same.
import { catalogRefresh } from "./codex-catalog.mjs";

try {
  const refresh = catalogRefresh();
  if (refresh) {
    await refresh();
    setInterval(refresh, 15000).unref();
  }
} catch {
  console.warn("kyoube: leaving the configured adapter models unchanged");
}
