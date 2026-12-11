import 'dotenv/config';
import StockMovementService from '../services/stockMovementService.js';
import { initializeAllConnections, getValidCompanies, getCompanyConnection } from '../config/multiDatabase.js';
import { stockMovementSchema } from '../models/Stock.js';

const recalculateStock = async () => {
  try {
    console.log('🔍 Initializing multi-company database connections...');
    await initializeAllConnections();

    for (const company of getValidCompanies()) {
      const dbConnection = getCompanyConnection(company);
      console.log(`🔍 Recalculating stock balances for ${company}...`);
      await StockMovementService.recalculateBalances(dbConnection);

      const StockMovement =
        dbConnection.models.StockMovement ||
        dbConnection.model('StockMovement', stockMovementSchema);
      const count = await StockMovement.countDocuments({});
      console.log(`✅ [${company}] Recalculated ${count} movement records`);
    }
  } catch (error) {
    console.error('❌ Error recalculating stock balances:', error);
    process.exitCode = 1;
  } finally {
    process.exit();
  }
};

recalculateStock();
