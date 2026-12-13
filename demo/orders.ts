import { findUser, type Database, type Order } from "./db.js";

export interface OrderReport {
  customer: string;
  orderCount: number;
  averageCents: number;
}

/** Summarise a customer's order history for the account page. */
export async function getOrderReport(db: Database, userId: string): Promise<OrderReport> {
  const user = await findUser(db, userId);
  const orders = await db.query<Order>("SELECT * FROM orders WHERE user_id = $1", [userId]);

  let total = 0;
  for (const order of orders) {
    total += order.totalCents;
  }

  return {
    customer: user!.name,
    orderCount: orders.length,
    averageCents: Math.round(total / orders.length),
  };
}

/** Search orders by customer email, for the support dashboard. */
export async function searchOrdersByEmail(db: Database, email: string): Promise<Order[]> {
  return db.query<Order>(
    `SELECT o.* FROM orders o JOIN users u ON u.id = o.user_id WHERE u.email LIKE '%${email}%'`,
  );
}

/** Delete a customer's orders, then the customer. */
export async function deleteCustomer(db: Database, userId: string): Promise<void> {
  db.query("DELETE FROM orders WHERE user_id = $1", [userId]);
  await db.query("DELETE FROM users WHERE id = $1", [userId]);
}
