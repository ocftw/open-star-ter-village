import { PlayerID } from 'boardgame.io';
import { JobSlotsSelector } from '@/game/store/slice/jobSlots';
import { ValidatableState, resolveJobAssignment, validateRecruit } from '@/game/core/stage/action/validate';
import { canPass } from './actionPanel';

/**
 * Per project slot id: the requirement rows the player could join, using the
 * same resolution and validation the server runs. With a selected job card only
 * that card is considered; with none, the union over every visible card.
 */
export function getJoinTargets(
  G: ValidatableState,
  playerID: PlayerID,
  jobId: string | null,
): Record<string, string[]> {
  const cards = G.table.jobSlots
    .filter((job) => jobId === null || job.id === jobId)
    .map((job) => JobSlotsSelector.getJobCardById(G.table.jobSlots, job.id))
    .filter((card) => !!card);
  const targets: Record<string, string[]> = {};
  for (const slot of G.table.projectBoard) {
    if (!slot.card) continue;
    const requirementNames = Object.keys(slot.card.requirements);
    targets[slot.id] = requirementNames.filter((jobName) =>
      cards.some((card) => {
        const assignment = resolveJobAssignment(G, playerID, playerID, card!, requirementNames, jobName);
        return assignment.valid && assignment.jobName === jobName &&
          canPass((opts) => validateRecruit(G, playerID, card!.id, slot.id, jobName, opts));
      }),
    );
  }
  return targets;
}
