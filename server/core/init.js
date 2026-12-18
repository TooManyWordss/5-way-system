import { initDiningSchema } from '../../dining-server.js';
import { storeContext, STORES } from './config.js';
import { db, initSchema } from './db.js';
import { seedTables } from '../tables/seed.js';
import { seedMenu } from '../menu/seed.js';
import { initShiftSchema } from '../shifts/schema.js';
import { initAccountSchema } from '../owners/accounts.js';
import { initMessageSchema } from '../messages/schema.js';
import { initTillMenuSchema } from '../menu/till-schema.js';
import { initPriceRiseSchema } from '../menu/price-rise-schema.js';
import { seedInventory, seedSheets20261205, seedMerch20261210, seedFries20261210, seedShrimp20261218 } from '../inventory/seed.js';
import { seedStaff } from '../staff/seed.js';
import { initPinSchema } from '../staff/pins.js';
import { initRolesSchema } from '../staff/roles.js';
import { initRequestSchema } from '../sales/request-store.js';
import { initHouseSchema } from '../sales/house-schema.js';
import { initPieceSchema } from '../inventory/piece-store.js';

for (const store of Object.keys(STORES)) storeContext.run(store, () => { initSchema(); initPinSchema(); initRolesSchema(); initRequestSchema(); seedMenu(); seedInventory(); seedSheets20261205(); seedMerch20261210(); seedFries20261210(); seedShrimp20261218(); initPieceSchema(); seedTables(); seedStaff(); initDiningSchema(db); initShiftSchema(); initAccountSchema(); initMessageSchema(); initHouseSchema(); initTillMenuSchema(); initPriceRiseSchema(); });
