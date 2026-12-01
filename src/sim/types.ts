export interface IdmParams {
  a: number; // max acceleration m/s^2
  b: number; // comfortable braking m/s^2
  T: number; // time headway s
  s0: number; // minimum gap m
  v0: number; // desired speed m/s
}

export interface Vehicle {
  id: number;
  route: number[]; // edge indices
  ri: number; // index into route of current edge
  lane: number;
  pos: number; // front bumper position along edge, m
  speed: number; // m/s
  acc: number;
  len: number;
  p: IdmParams;
  v0Factor: number;
  laneCooldown: number;
  cleared: boolean; // passed stop/yield decision at current edge end
  wait: number; // seconds spent waiting near the end of the current edge
  born: number;
  freeFlowTime: number;
  crashAt?: number; // position along the current edge where this vehicle will crash
  crashKind?: 'segment' | 'node';
  crashed?: { until: number; severity: string; id: number }; // set while the vehicle is a wreck
}
