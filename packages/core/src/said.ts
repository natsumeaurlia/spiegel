import { readStanding, type SaidStanding } from "./standing";
import { topicOf, type TopicFind } from "./topics";
import { findValues } from "./values";

/** Everything the ledgers keep from what one person said in one text. */
export interface Said extends SaidStanding {
  /** Sentences that state a value or a doing, for the history of values. */
  values: string[];
  /** What each request was about, for the timeline. */
  topics: TopicFind[];
}
export const readSaid = (text: string): Said => {
  const topic = topicOf(text);
  return {
    ...readStanding(text),
    values: findValues(text).map((x) => text.slice(x.start, x.end)),
    topics: topic ? [topic] : [],
  };
};
