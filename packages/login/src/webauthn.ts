export const passkeyCount = async (db: D1Database, userId: string): Promise<number> => {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM passkey WHERE user_id = ?")
    .bind(userId)
    .first<{ count: number }>();
  return row?.count ?? 0;
};
