import { boolean, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

/** Identity owns people, their role and the organisation they belong to (centre / district). */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  centreId: text('centre_id'),
  centreName: text('centre_name'),
  districtId: text('district_id'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
