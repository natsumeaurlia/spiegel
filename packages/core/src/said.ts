import { readStanding, type SaidStanding } from "./standing";
import { findValues } from "./values";

/** Everything the ledgers keep from what one person said in one text. */
export interface Said extends SaidStanding {
  /** Sentences that state a value or a doing, for the history of values. */
  values: string[];
}
export const readSaid = (text: string): Said => ({
  ...readStanding(text),
  values: findValues(text).map((x) => text.slice(x.start, x.end)),
});
