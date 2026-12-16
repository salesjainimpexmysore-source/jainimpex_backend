import { counterSchema } from "../models/Counter.js";

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const getCounterModel = (dbConnection) =>
  dbConnection.models.Counter || dbConnection.model("Counter", counterSchema);

/**
 * Atomically increments and returns the next sequence number for `counterId`.
 * On first use for a counterId, seeds from `seedFn()` so existing records are
 * never collided with, even under concurrent requests.
 */
export const getNextSeededSequence = async (dbConnection, counterId, seedFn) => {
  const Counter = getCounterModel(dbConnection);

  const existing = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { sequence: 1 } },
    { new: true }
  );
  if (existing) return existing.sequence;

  const seed = Math.max(0, Number(await seedFn()) || 0);
  try {
    await Counter.collection.insertOne({
      _id: counterId,
      sequence: seed,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }

  const next = await Counter.findOneAndUpdate(
    { _id: counterId },
    { $inc: { sequence: 1 } },
    { new: true }
  );
  return next.sequence;
};

/**
 * Finds the highest trailing integer suffix among documents whose `field`
 * matches `^${prefix}(\\d+)$`, then atomically allocates the next unused
 * `${prefix}${paddedNumber}` via Counter.
 */
export const generatePrefixedDocumentNumber = async (
  dbConnection,
  { counterId, Model, field, prefix, padLength = 4, extraFilter = {} }
) => {
  const escaped = escapeRegex(prefix);
  const pattern = new RegExp(`^${escaped}(\\d+)$`);

  const seedFn = async () => {
    const docs = await Model.find({
      ...extraFilter,
      [field]: { $regex: `^${escaped}\\d+$` },
    })
      .select({ [field]: 1 })
      .lean();

    let maxNum = 0;
    for (const doc of docs) {
      const val = doc?.[field];
      if (!val) continue;
      const match = String(val).match(pattern);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!Number.isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    }
    return maxNum;
  };

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const seq = await getNextSeededSequence(dbConnection, counterId, seedFn);
    const candidate = `${prefix}${String(seq).padStart(padLength, "0")}`;
    const taken = await Model.exists({ [field]: candidate });
    if (!taken) {
      return candidate;
    }
  }

  // Fallback only if 25 consecutive pre-existing manual numbers collide
  return `${prefix}${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 100)
    .toString()
    .padStart(2, "0")}`;
};
