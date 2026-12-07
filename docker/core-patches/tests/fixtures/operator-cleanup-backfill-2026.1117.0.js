export async function backfillPrincipalAccessCompatibility(db) {
    const now = new Date();
    const nonTerminalAgents = await db
