import bcrypt from 'bcryptjs';
import { appendEvent, EventTypes, type Db, type Role } from '@skillpass/common';
import { users } from './schema.js';

interface SeedUser {
  username: string;
  name: string;
  role: Role;
  centreId?: string;
  centreName?: string;
  districtId?: string;
}

export const DISTRICTS = [
  { id: 'D-PUNE', name: 'Pune' },
  { id: 'D-NASHIK', name: 'Nashik' },
];

/** Demo organisation: 2 districts, 3 officers each (so quorum=2 still works when one is on leave). */
export const SEED_USERS: SeedUser[] = [
  { username: 'centre.pune', name: 'Sunrise Skills Centre', role: 'CENTRE', centreId: 'C-PUNE-001', centreName: 'Sunrise Skills Centre, Pune', districtId: 'D-PUNE' },
  { username: 'centre.nashik', name: 'Godavari Training Institute', role: 'CENTRE', centreId: 'C-NASHIK-001', centreName: 'Godavari Training Institute, Nashik', districtId: 'D-NASHIK' },
  { username: 'officer.pune1', name: 'Anita Deshmukh', role: 'DISTRICT_OFFICER', districtId: 'D-PUNE' },
  { username: 'officer.pune2', name: 'Rahul Joshi', role: 'DISTRICT_OFFICER', districtId: 'D-PUNE' },
  { username: 'officer.pune3', name: 'Meera Kulkarni', role: 'DISTRICT_OFFICER', districtId: 'D-PUNE' },
  { username: 'officer.nashik1', name: 'Suresh Patil', role: 'DISTRICT_OFFICER', districtId: 'D-NASHIK' },
  { username: 'officer.nashik2', name: 'Kavita More', role: 'DISTRICT_OFFICER', districtId: 'D-NASHIK' },
  { username: 'officer.nashik3', name: 'Vikram Shinde', role: 'DISTRICT_OFFICER', districtId: 'D-NASHIK' },
  { username: 'quality1', name: 'Priya Nair (Quality)', role: 'QUALITY' },
  { username: 'quality2', name: 'Arjun Rao (Quality)', role: 'QUALITY' },
  { username: 'state1', name: 'Dr. Leela Iyer (State Office)', role: 'STATE' },
  { username: 'state2', name: 'Manoj Gupta (State Office)', role: 'STATE' },
];

export const DEMO_PASSWORD = 'password';

export async function seedUsers(db: Db): Promise<number> {
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  let created = 0;
  for (const u of SEED_USERS) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({ ...u, passwordHash: hash })
        .onConflictDoNothing({ target: users.username })
        .returning();
      if (!row) return;
      created++;
      await appendEvent(tx, 'identity', {
        type: EventTypes.UserRegistered,
        aggregate: { type: 'user', id: row.id, version: 1 },
        refs: { userId: row.id },
        scope: { districtId: row.districtId ?? undefined, centreId: row.centreId ?? undefined },
        data: { userId: row.id, username: row.username, name: row.name, role: row.role, districtId: row.districtId, centreId: row.centreId, active: row.active },
      });
    });
  }
  return created;
}
