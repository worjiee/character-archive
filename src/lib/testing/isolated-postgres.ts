import { randomUUID } from "node:crypto";
import { Client } from "pg";

export interface IsolatedPostgresDatabase {
  connectionString: string;
  databaseName: string;
  dispose(): Promise<void>;
}

export async function createIsolatedPostgresDatabase(baseConnectionString: string, label: string): Promise<IsolatedPostgresDatabase> {
  const base = new URL(baseConnectionString);
  const templateDatabase = decodeURIComponent(base.pathname.replace(/^\//u, ""));
  if (!/^[A-Za-z0-9_-]{1,63}$/u.test(templateDatabase)) throw new Error("TEST_DATABASE_TEMPLATE_INVALID");
  const normalizedLabel = label.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 20) || "suite";
  const databaseName = `ca_${normalizedLabel}_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 10)}`.slice(0, 63);
  const adminUrl = new URL(base);
  adminUrl.pathname = "/postgres";
  adminUrl.searchParams.delete("schema");
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${identifier(databaseName)} TEMPLATE ${identifier(templateDatabase)}`);
  } finally {
    await admin.end();
  }
  const isolatedUrl = new URL(base);
  isolatedUrl.pathname = `/${databaseName}`;
  let disposed = false;
  return {
    connectionString: isolatedUrl.toString(),
    databaseName,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const cleanup = new Client({ connectionString: adminUrl.toString() });
      await cleanup.connect();
      try {
        await cleanup.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [databaseName]);
        await cleanup.query(`DROP DATABASE IF EXISTS ${identifier(databaseName)}`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
