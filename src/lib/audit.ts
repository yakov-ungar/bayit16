import { Db, q } from './db.js';
export type Actor = { type: 'admin' | 'resident' | 'system'; id: number | null };
export const SYSTEM: Actor = { type: 'system', id: null };
export async function audit(db: Db, actor: Actor, action: string, entity: string, entityId: string | number | null, details: object = {}) {
  await q(db, 'INSERT INTO audit_log (actor_type, actor_id, action, entity, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6)',
    [actor.type, actor.id, action, entity, entityId === null ? null : String(entityId), JSON.stringify(details)]);
}
export const adminId = (a: Actor) => (a.type === 'admin' ? a.id : null);
