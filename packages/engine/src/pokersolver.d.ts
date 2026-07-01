// Ambient types for the untyped `pokersolver` package. Referenced from
// evaluate.ts via a triple-slash directive so it is included in every
// consumer's compilation (engine AND server), not just this package's.
declare module "pokersolver" {
  export interface SolvedHand {
    name: string;
    descr: string;
    rank: number;
  }
  export const Hand: {
    solve(cards: string[], game?: string): SolvedHand;
    winners(hands: SolvedHand[]): SolvedHand[];
  };
  const _default: { Hand: typeof Hand };
  export default _default;
}
