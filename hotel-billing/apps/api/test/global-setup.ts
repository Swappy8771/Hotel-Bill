import pg from "pg";

// Creates the test database on first run (connects to the maintenance database, not the test one).
export default async function () {
  const url = new URL(process.env.DATABASE_OWNER_URL!);
  const name = url.pathname.slice(1);
  url.pathname = "/postgres";
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    const exists = await c.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
    if (!exists.rowCount) {
      await c.query(`CREATE DATABASE "${name}"`);
      await c.query(`GRANT CONNECT ON DATABASE "${name}" TO hb_app`);
    }
  } finally { await c.end(); }
}
