import { Prisma, PrismaClient } from "@prisma/client";
import "./env"; // sets DATABASE_URL from the Supabase integration's variables when needed

/** No free connection, or the database couldn't be reached: the query never ran, so repeating it is always safe. */
const NEVER_RAN = ["P2024", "P1001"];
const RETRY_DELAYS_MS = [250, 1000];

const codeOf = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError ? err.code : err instanceof Prisma.PrismaClientInitializationError ? err.errorCode : undefined;

/** The database is busy or unreachable for now, as opposed to a query that will fail every time. */
export const isDbUnavailable = (err: unknown) =>
  err instanceof Prisma.PrismaClientInitializationError || ["P2024", "P1001", "P1002", "P1008", "P1017"].includes(codeOf(err) ?? "");

/** Runs a query again if it never reached the database. */
export async function withDbRetry<T>(run: () => Promise<T>, delays = RETRY_DELAYS_MS): Promise<T> {
  for (const delay of delays) {
    try {
      return await run();
    } catch (err) {
      if (!NEVER_RAN.includes(codeOf(err) ?? "")) throw err;
      await new Promise((r) => setTimeout(r, delay + Math.random() * delay));
    }
  }
  return run();
}

const createClient = () =>
  // Only queries are wrapped, so the client keeps its ordinary type.
  new PrismaClient().$extends({
    query: { $allOperations: ({ args, query }) => withDbRetry(() => query(args)) },
  }) as unknown as PrismaClient;

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
