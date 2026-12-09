// What a request's tokens weigh when a window's rise is split by tokens (decision 227): the API list price per million tokens of
// each model family. Only the ratio between sessions matters, so the newest model of each family stands for it, and a cache write
// is priced as a 5-minute one (1.25 times the input). Source: Anthropic's API pricing as of 2026-11 (Claude Fable 5.2, Opus 5.5,
// Sonnet 5.5, Haiku 5.5); cache reads as listed for each, Haiku's at a tenth of its input.

export interface Price {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

const PRICES: readonly { family: string; price: Price }[] = [
  { family: "fable", price: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } },
  { family: "mythos", price: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 } },
  { family: "opus", price: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  { family: "sonnet", price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
  { family: "haiku", price: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
];

/** A model's price by its family's name in its id; a model of no known family is priced as the middle one, Sonnet. */
export function priceOf(model: string | undefined): Price {
  const name = (model ?? "").toLowerCase();
  return (PRICES.find((each) => name.includes(each.family)) ?? PRICES.find((each) => each.family === "sonnet")!).price;
}

/** The token counts of one request. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** A request's weight: what it would cost at the API's prices, in dollars. */
export function weigh(model: string | undefined, tokens: TokenCounts): number {
  const price = priceOf(model);
  return (tokens.input * price.input + tokens.output * price.output + tokens.cacheWrite * price.cacheWrite + tokens.cacheRead * price.cacheRead) / 1e6;
}
