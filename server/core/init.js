import { initDiningSchema } from '../../dining-server.js';
import { storeContext, STORES } from './config.js';
import { db, initSchema } from './db.js';
import { seedTables } from '../tables/seed.js';
import { seedMenu } from '../menu/seed.js';
import { seedInventory } from '../inventory/seed.js';
import { seedStaff } from '../staff/seed.js';
import { initPinSchema } from '../staff/pins.js';
import { initPieceSchema } from '../inventory/piece-store.js';

for (const store of Object.keys(STORES)) storeContext.run(store, () => { initSchema(); initPinSchema(); seedMenu(); seedInventory(); initPieceSchema(); seedTables(); seedStaff(); initDiningSchema(db); });
