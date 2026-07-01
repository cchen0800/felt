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
