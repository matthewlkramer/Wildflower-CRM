/**
 * Read-only release preview; never archives anything.
 * --emit-query produces parameterized SQL for the managed production replica.
 * --production is for the owner's Shell, with PROD_DATABASE_URL already set.
 */
import { Client } from "pg";
import { PgDialect } from "drizzle-orm/pg-core";
import { meetingRuleArchivePreviewSql } from "../lib/crmMeeting";

async function main() {
  const args = new Set(process.argv.slice(2));
  if ([...args].some(a => !["--emit-query", "--historical-admission", "--without-restores", "--production"].includes(a)))
    throw new Error("invalid_arguments");
  const dialect = new PgDialect();
  if (args.has("--emit-query")) {
    process.stdout.write(JSON.stringify(dialect.sqlToQuery(meetingRuleArchivePreviewSql({
      historicalAdmission: args.has("--historical-admission"), withoutRestores: args.has("--without-restores"),
    }))) + "\n");
    return;
  }
  const key = args.has("--production") ? "PROD_DATABASE_URL" : "DATABASE_URL";
  if (!process.env[key]) throw new Error("connection_not_configured");
  const client = new Client({ connectionString: process.env[key] });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows } = await client.query<{ table_name: string; column_name: string }>(
      `SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public'
       AND ((table_name='calendar_events' AND column_name='crm_admitted_at') OR table_name='calendar_event_inclusion_restores')`);
    const options = {
      historicalAdmission: !rows.some(r => r.table_name === "calendar_events"),
      withoutRestores: !rows.some(r => r.table_name === "calendar_event_inclusion_restores"),
    };
    const query = dialect.sqlToQuery(meetingRuleArchivePreviewSql(options));
    const result = await client.query(query.sql, query.params);
    process.stdout.write(JSON.stringify({ ...result.rows[0], historical_admission_on_publish: options.historicalAdmission,
      read_only: true, writes: 0 }) + "\n");
    await client.query("ROLLBACK");
  } finally {
    await client.end();
  }
}
main().catch(() => { process.stderr.write("Read-only archive preview failed; no changes made. Check access/schema and the release runbook.\n"); process.exitCode = 1; });
