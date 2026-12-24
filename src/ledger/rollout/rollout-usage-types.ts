import type { Stage, Usage } from "../cost-facts/usage";

export type RolloutUsage = Usage;
export type RolloutIncrement = {
  session_id: string;
  role: string;
  model: string | null;
  ts: string | null;
  from_ts?: string;
  identity?: string;
  cumulative?: boolean;
  workflow_stage?: Stage;
  usage: RolloutUsage;
};

export type MirrorIdentity = {
  current: string;
  first: string | null;
  legacy: string | null;
  firstTs: string;
  nativeTs: string;
  completeTs: string;
};

export type Note = (message: string) => void;

export type Sample = {
  native: boolean;
  id: string | null;
  responseId: string | null;
  requestId: string | null;
  threadTotal: boolean;
  total: RolloutUsage | null;
  last: RolloutUsage | null;
  placeholder: boolean;
  model: string | null;
  ts: string | null;
  turn: string | null;
  explicitTurn: boolean;
  turnStart: string | undefined;
  ordinal: number | null;
  modelEpoch: number;
  fresh: boolean;
};
