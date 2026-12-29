import type { Rule } from '@/game/store/slice/rule';
import { RuleSelector } from '@/game/store/slice/rule';

export interface RoundProgress {
  current: number;
  total: number;
}

/** Public round progress (#553); nothing before round 1 or when rules are unavailable. */
export function getRoundProgress(round: number, rules: Rule | undefined): RoundProgress | null {
  if (!rules || !Number.isFinite(round) || round < 1) return null;
  return { current: round, total: RuleSelector.getTotalRounds(rules) };
}

export const roundProgressLabel = ({ current, total }: RoundProgress) => `第 ${current} 輪，共 ${total} 輪 · Round ${current} of ${total}`;
