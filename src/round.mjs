import { randomUUID } from 'node:crypto';
import { now } from './store.mjs';

export function activePhaseOf(round) {
  return round?.phases?.[round.phaseIndex ?? 0] ?? null;
}

function isInitialTurn(round, turn) {
  if (turn.isPing || turn.synthesize || turn.phaseKind === 'synthesize') return false;
  // A Bridge dispatch also tags its initial invitees with relayedBy.
  return (!turn.relayedBy && turn.fromSeq == null)
    || (round.dispatchedBy != null && turn.relayedBy === round.dispatchedBy && turn.fromSeq === round.triggerSeq);
}

export function isBlindTurn(round, turn) {
  if (!round || turn.isPing) return false;
  const phase = activePhaseOf(round);
  const kind = turn.phaseKind ?? phase?.kind;
  if (kind === 'propose') return true;
  if ((phase?.mode ?? round.mode) !== 'parallel' || !isInitialTurn(round, turn)) return false;
  // Count original invitees even after they finish. A relay added to a solo
  // conversation must never retroactively turn it into a blind round.
  return round.turns.some(peer => peer.agent !== turn.agent && isInitialTurn(round, peer));
}

function critiquePhases(order, maxRelays) {
  return [
    { id: 'critique', kind: 'critique', mode: 'sequential', maxRelays, order: order.slice(0, -1) },
    { id: 'synthesize', kind: 'synthesize', mode: 'sequential', maxRelays: 0, order: order.slice(-1), terminal: true }
  ];
}

export function enterPhase(round, index, cutoffSeq) {
  round.phaseIndex = index;
  const phase = activePhaseOf(round);
  for (const agent of phase.order) {
    round.turns.push({
      id: randomUUID(), agent, status: 'pending',
      phaseIndex: index, phaseKind: phase.kind, phaseCutoffSeq: cutoffSeq,
      ...(phase.terminal ? { synthesize: true } : {})
    });
  }
}

export function buildRound(room, { mode, order, triggerSeq, threadSeq, phaseKind, synthesizeLast, dispatchedBy }) {
  const maxRelays = room.maxRelays ?? 3;
  const round = {
    id: randomUUID(), number: ++room.roundCount, startedAt: now(), triggerSeq,
    mode: mode === 'huddle' && order.length < 2 ? 'parallel' : mode,
    ...(threadSeq != null ? { threadSeq } : {}),
    ...(dispatchedBy ? { dispatchedBy } : {}),
    maxRelays, relaysUsed: 0, relayCapped: false, turns: []
  };
  if (round.mode === 'huddle') {
    round.phases = [
      { id: 'propose', kind: 'propose', mode: 'parallel', maxRelays: 0, order: [...order] },
      ...critiquePhases([...order].reverse(), maxRelays)
    ];
  } else if (phaseKind === 'critique' && synthesizeLast && order.length >= 2) {
    round.mode = 'sequential';
    round.phases = critiquePhases(order, maxRelays);
  }
  if (round.phases) {
    round.pendingConstraints = [];
    enterPhase(round, 0, triggerSeq);
  } else {
    round.turns = order.map((agent, idx) => ({
      id: randomUUID(), agent, status: 'pending',
      ...(phaseKind ? { phaseKind } : {}),
      ...(synthesizeLast && idx === order.length - 1 ? { synthesize: true, phaseKind: 'synthesize' } : {})
    }));
  }
  if (dispatchedBy) {
    for (const turn of round.turns) Object.assign(turn, { relayedBy: dispatchedBy, fromSeq: triggerSeq });
  }
  return round;
}
