import GameStore, { GameState } from '@/game/store/store';
import { PlayersMutator } from '@/game/store/slice/players';
import { ProjectBoardMutator, ProjectBoardSelector } from '@/game/store/slice/projectBoard';
import { ProjectSlotMutator } from '@/game/store/slice/projectSlot/projectSlot';
import { JobSlotsMutator } from '@/game/store/slice/jobSlots';
import { ActionSlotMutator } from '@/game/store/slice/actionSlot';
import { RuleMutator } from '@/game/store/slice/rule';
import { ProjectCard } from '@/game/card';
import { resolveJobAssignment, validateRecruit } from '@/game/core/stage/action/validate';
import { SLASH_WILD_JOB_NAME, getSlashWildJobCardId } from '@/game/core/slashWildJob';
import { canPass } from './actionPanel';
import { getJoinTargets } from './joinTargets';

const PROJECT: ProjectCard = {
  id: 'p1', name: '測試專案', difficulty: 1, description: '',
  requirements: { 工程師: 4, 視覺設計: 2 },
};
const ENGINEER = { id: 'j1', name: '工程師' };
const DESIGNER = { id: 'j2', name: '視覺設計' };
const LAWYER = { id: 'j3', name: '法務合規' };

const makeG = (cards = [ENGINEER, DESIGNER, LAWYER]): GameState => {
  const G = GameStore.initialState();
  PlayersMutator.initialize(G.players, ['0', '1']);
  PlayersMutator.resetActionTokens(G.players, '0', 4);
  PlayersMutator.resetWorkerTokens(G.players, '0', 12);
  PlayersMutator.resetOvertimeTokens(G.players, '0', 1);
  ProjectBoardMutator.initialize(G.table.projectBoard, 8);
  JobSlotsMutator.addJobCards(G.table.jobSlots, cards);
  return G;
};

const withProject = (G: GameState) => {
  ProjectBoardMutator.add(G.table.projectBoard, PROJECT);
  const slot = ProjectBoardSelector.getSlotByCard(G.table.projectBoard, PROJECT);
  ProjectSlotMutator.assignOwner(slot, '1', 1);
  return slot;
};

/** Independent oracle: resolved profession equals the tried one and validateRecruit passes. */
const oracle = (G: GameState, jobId: string | null) => {
  const out: Record<string, string[]> = {};
  for (const slot of G.table.projectBoard) {
    if (!slot.card) continue;
    const names = Object.keys(slot.card.requirements);
    out[slot.id] = names.filter((name) => G.table.jobSlots.some((job) => {
      if (jobId !== null && job.id !== jobId) return false;
      const card = job as never;
      const a = resolveJobAssignment(G, '0', '0', card, names, name);
      return a.valid && a.jobName === name &&
        canPass((o) => validateRecruit(G, '0', job.id, slot.id, name, o));
    }));
  }
  return out;
};

describe('getJoinTargets', () => {
  it('lists only the selected card profession when several rows are open', () => {
    const G = makeG();
    const slot = withProject(G);
    const targets = getJoinTargets(G, '0', 'j1');
    expect(targets[slot.id]).toEqual(['工程師']);
    expect(targets).toEqual(oracle(G, 'j1'));
  });

  it('is empty for a card the project does not need', () => {
    const G = makeG();
    const slot = withProject(G);
    expect(getJoinTargets(G, '0', 'j3')[slot.id]).toEqual([]);
  });

  it('excludes a full row', () => {
    const G = makeG();
    const slot = withProject(G);
    ProjectSlotMutator.assignWorker(slot, '視覺設計', '1', 2);
    expect(getJoinTargets(G, '0', 'j2')[slot.id]).toEqual([]);
    expect(getJoinTargets(G, '0', null)[slot.id]).toEqual(['工程師']);
  });

  it('excludes a row where the player already has a worker', () => {
    const G = makeG();
    const slot = withProject(G);
    ProjectSlotMutator.assignWorker(slot, '工程師', '0', 1);
    expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual([]);
    expect(getJoinTargets(G, '0', 'j1')).toEqual(oracle(G, 'j1'));
  });

  it('with no selection is the union over all market cards', () => {
    const G = makeG();
    const slot = withProject(G);
    expect(getJoinTargets(G, '0', null)[slot.id]).toEqual(['工程師', '視覺設計']);
    expect(getJoinTargets(G, '0', null)).toEqual(oracle(G, null));
  });

  it('uses overtime only when the slot is taken and an overtime token remains', () => {
    const G = makeG();
    const slot = withProject(G);
    ActionSlotMutator.occupy(G.table.actionSlots.recruit);
    expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual(['工程師']);
    PlayersMutator.resetOvertimeTokens(G.players, '0', 0);
    expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual([]);
  });

  it('is empty when AP is short even with overtime', () => {
    const G = makeG();
    const slot = withProject(G);
    ActionSlotMutator.occupy(G.table.actionSlots.recruit);
    PlayersMutator.resetActionTokens(G.players, '0', 0);
    expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual([]);
    expect(getJoinTargets(G, '0', null)).toEqual(oracle(G, null));
  });

  describe('legacy entitlement not yet spent', () => {
    const legacy = () => {
      const G = makeG();
      RuleMutator.setEventIgnoreFirstWorkerRequirement(G.rules, ['0'], true);
      const slot = withProject(G);
      return { G, slot };
    };
    it('a matching card fills its own row only', () => {
      const { G, slot } = legacy();
      expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual(['工程師']);
    });
    it('a mismatched card can fill any open row', () => {
      const { G, slot } = legacy();
      expect(getJoinTargets(G, '0', 'j3')[slot.id]).toEqual(['工程師', '視覺設計']);
      expect(getJoinTargets(G, '0', 'j3')).toEqual(oracle(G, 'j3'));
    });
  });

  describe('斜槓青年 wild card', () => {
    const wild = (owner = '0') => {
      const G = makeG();
      RuleMutator.enableSlashWildJobCard(G.rules);
      RuleMutator.setEventIgnoreFirstWorkerRequirement(G.rules, ['0', '1'], true);
      const id = getSlashWildJobCardId(owner, G.table.round);
      JobSlotsMutator.addJobCards(G.table.jobSlots, [{ id, name: SLASH_WILD_JOB_NAME }]);
      return { G, slot: withProject(G), id };
    };
    it('can fill every open row', () => {
      const { G, slot, id } = wild();
      expect(getJoinTargets(G, '0', id)[slot.id]).toEqual(['工程師', '視覺設計']);
      expect(getJoinTargets(G, '0', id)).toEqual(oracle(G, id));
    });
    it('excludes a full row', () => {
      const { G, slot, id } = wild();
      ProjectSlotMutator.assignWorker(slot, '視覺設計', '1', 2);
      expect(getJoinTargets(G, '0', id)[slot.id]).toEqual(['工程師']);
    });
    it('excludes a row where the player already has a worker', () => {
      const { G, slot, id } = wild();
      ProjectSlotMutator.assignWorker(slot, '工程師', '0', 1);
      expect(getJoinTargets(G, '0', id)[slot.id]).toEqual(['視覺設計']);
    });
    it('offers nothing for a card dealt to another player', () => {
      const { G, slot, id } = wild('1');
      expect(getJoinTargets(G, '0', id)[slot.id]).toEqual([]);
    });
    it('does not let an ordinary card fill other rows', () => {
      const { G, slot } = wild();
      expect(getJoinTargets(G, '0', 'j1')[slot.id]).toEqual(['工程師']);
      expect(getJoinTargets(G, '0', 'j3')[slot.id]).toEqual([]);
    });
  });
});
