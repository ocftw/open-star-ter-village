import PostgresAdapter from '@auth/pg-adapter';
import type { Pool } from 'pg';

export function memberAdapter(db: Pool): ReturnType<typeof PostgresAdapter> {
  return {
    ...PostgresAdapter(db),
    async createUser(user) {
      const contactEmail = 'contactEmail' in user && typeof user.contactEmail === 'string' ? user.contactEmail : null;
      const { rows } = await db.query(
        `insert into users (contact_email) values ($1) returning id, name, email, "emailVerified", image`,
        [contactEmail],
      );
      return rows[0];
    },
  };
}
