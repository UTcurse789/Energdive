import { Pool, PoolClient, QueryResultRow } from "pg";

// ---------------------------------------------------------------------------
// Production-grade PostgreSQL connection pool
// ---------------------------------------------------------------------------
// DigitalOcean Managed PG uses CA-signed certs. pg v8+ changed SSL handling:
// when `sslmode=require` is in the URL, pg validates the certificate chain.
// For managed PG (DigitalOcean, Supabase, etc.) we must strip sslmode from
// the URL and configure SSL purely in code with rejectUnauthorized: false.
// ---------------------------------------------------------------------------

const globalForPg = globalThis as unknown as { pool: Pool | undefined };

function createPool(): Pool {
    // Strip sslmode from connection string — we handle SSL in code
    const rawUrl = process.env.DATABASE_URL || "";
    const connectionString = rawUrl.replace(/[?&]sslmode=[^&]*/g, "");
    const isLocalDatabase =
        process.env.NODE_ENV !== "production" &&
        /^postgres(ql)?:\/\/(.*@)?(localhost|127\.0\.0\.1)(:\d+)?\//i.test(connectionString);

    if (process.env.NODE_ENV === "development" && process.env.LOCAL_SUBSCRIBE_MOCK_EXTERNALS === "true" && !isLocalDatabase) {
        throw new Error("Local onboarding tests require a loopback PostgreSQL database. Check .env.local and restart the development server.");
    }

    const pool = new Pool({
        connectionString,
        ssl: isLocalDatabase
            ? false
            : {
                rejectUnauthorized: false, // Required for DigitalOcean / self-signed certs
            },

        // Pool tuning
        max: process.env.NODE_ENV === "production" ? 20 : 5, // Reduce max connections in dev to prevent DB exhaustion
        idleTimeoutMillis: 30_000,        // close idle clients after 30s
        connectionTimeoutMillis: 30_000,  // wait up to 30s for a connection (Next.js dev fires many concurrent requests)
        allowExitOnIdle: true,            // let Node exit even if pool has idle clients
        statement_timeout: 10_000,        // kill queries running > 10s
        keepAlive: true,
    });

    // Error handling to prevent "Error: Connection terminated unexpectedly" crashing the app
    pool.on('error', (err) => {
        console.error('Unexpected error on idle client', err);
    });

    return pool;
}

const pool: Pool = globalForPg.pool ?? createPool();

// In development, cache on globalThis so the pool survives hot-reloads
if (process.env.NODE_ENV !== "production") {
    globalForPg.pool = pool;
}

// Graceful shutdown — release all connections when PM2 restarts
const shutdown = async () => {
    try {
        await pool.end();
    } catch {
        // ignore
    }
    process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Run a parameterized SQL query (auto-acquires + releases client). */
export async function query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
) {
    return pool.query<T>(text, params);
}

/** Acquire a dedicated client for manual transaction control.
 *  ALWAYS call `client.release()` in a `finally` block. */
export async function getClient(): Promise<PoolClient> {
    return pool.connect();
}

export default pool;
