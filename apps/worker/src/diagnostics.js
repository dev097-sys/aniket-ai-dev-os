export async function getDiagnostics(db) {
  const queries = {
    tasks: "SELECT status, COUNT(*) AS count FROM tasks GROUP BY status",
    memories: "SELECT status, COUNT(*) AS count FROM memories GROUP BY status",
    plans: "SELECT status, COUNT(*) AS count FROM plans GROUP BY status",
    agent_runs: "SELECT status, COUNT(*) AS count FROM agent_runs GROUP BY status",
    artifacts: "SELECT COUNT(*) AS count FROM artifacts",
    evaluations: "SELECT status, COUNT(*) AS count FROM evaluation_runs GROUP BY status",
    pending_outbox: "SELECT COUNT(*) AS count FROM sync_outbox WHERE status = 'PENDING'",
    offline_sync_receipts: "SELECT COUNT(*) AS count FROM sync_operations",
  };
  const result = {};
  for (const [key, sql] of Object.entries(queries)) {
    const rows = await db.prepare(sql).all();
    result[key] = rows.results || [];
  }
  return {
    generated_at: Math.floor(Date.now() / 1000),
    data_is_aggregate_only: true,
    stores: result,
  };
}
