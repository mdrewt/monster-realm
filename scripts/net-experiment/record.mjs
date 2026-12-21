// The one build's record, assembled (docs/net-experiment.md, "The record"): a night's figures
// beside their bounds and the model's, the door walk's arrival stands, and, against an earlier
// night walked on the same plans, that night's figures and the paired comparison. Pure.
import { compareToModel, modelFigure } from './model.mjs';
import { countedRows, toWalkRecords } from './records.mjs';
import { median } from './stats.mjs';
import { boundChecks, cellMeans, compareNights, MEASURES } from './verdict.mjs';

const keyOf = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;
const cellKeyOfRow = (r) => `${r.row_key}|${r.link}|${r.rate_hz}`;

/** One night's own figures over its scheduled cells. */
function figures(rows, records, cells) {
  const scheduled = new Set(cells.map(keyOf));
  const ofPlan = records.filter((r) => scheduled.has(keyOf(r.cell)));
  const recorded = new Set(ofPlan.map((r) => keyOf(r.cell)));
  const counted = countedRows(rows);
  return {
    bounds: boundChecks(records, cells),
    per_cell: cellMeans(records, cells).map((entry) => {
      const model = modelFigure({ ...entry.cell, measure: entry.measure });
      return { ...entry, model, vs_model: compareToModel(entry.mean, model) };
    }),
    arrival_stand: cells
      .filter((c) => c.row_key === 'door-walk')
      .map((cell) => {
        const values = counted
          .filter((r) => cellKeyOfRow(r) === keyOf(cell) && Number.isFinite(r.arrival_stand_ms))
          .map((r) => r.arrival_stand_ms);
        return {
          cell,
          n: values.length,
          under_50: values.filter((v) => v < 50).length,
          median_ms: values.length === 0 ? null : median(values),
        };
      }),
    flagged: Object.fromEntries(
      MEASURES.map((m) => [
        m,
        ofPlan.filter((r) => r.measures[m].applies && r.measures[m].value === null).length,
      ]),
    ),
    missing: cells.filter((c) => !recorded.has(keyOf(c))),
  };
}

/**
 * The record of a night's rows (`rows`, of stage `night`) over its scheduled cells: each bound
 * check, each cell's mean beside the model's figure, the door walk's arrival stands per cell, the
 * walks a measure is flagged on and the cells with no walk. `against` (`{ rows }`: an earlier
 * night's rows, re-scored) adds that night's own figures and the paired comparison, seeded by `seed`.
 */
export function nightRecord({ rows, cells, seed, against = null }) {
  const records = toWalkRecords(rows);
  const out = { ...figures(rows, records, cells), against: null };
  if (against !== null) {
    const baseline = toWalkRecords(against.rows);
    const { comparisons, per_cell } = compareNights(records, baseline, cells, { seed });
    out.against = {
      ...figures(against.rows, baseline, cells),
      comparisons,
      per_cell_paired: per_cell,
    };
  }
  return out;
}
