/** Minimal data layer for the sample shop API that CodeLens reviews in demo PRs. */
export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Order {
  id: string;
  userId: string;
  totalCents: number;
  createdAt: Date;
}

export interface Database {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Returns undefined when no user has this id. */
export async function findUser(db: Database, id: string): Promise<User | undefined> {
  const rows = await db.query<User>("SELECT id, email, name FROM users WHERE id = $1", [id]);
  return rows[0];
}

/** Returns one page of a user's orders, newest first. The orders table has millions of rows. */
export async function listOrders(db: Database, userId: string, limit: number, offset = 0): Promise<Order[]> {
  return db.query<Order>(
    'SELECT id, user_id AS "userId", total_cents AS "totalCents", created_at AS "createdAt" ' +
      "FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    [userId, limit, offset],
  );
}
