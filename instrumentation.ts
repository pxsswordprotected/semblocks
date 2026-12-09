// Runs once when the Next server boots. Starts the unattended sync scheduler
// (no-op unless AUTO_SYNC_ENABLED is set; see lib/auto-sync.ts).
export async function register() {
  // Dynamic on purpose, and the check must wrap the import inline: Next also
  // compiles this file for the edge runtime, which cannot load better-sqlite3.
  // The inline NEXT_RUNTIME test lets the bundler drop the import there.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startAutoSync } = await import("./lib/auto-sync.ts");
    startAutoSync();
  }
}
