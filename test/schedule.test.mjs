import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulator } from '../src/simulator.mjs';
import { normalizeScenario } from '../src/scenario.mjs';

const traffic = [
  { id: 'alerts', kind: 'alarm', source: '10.0.0.0/26', destination: '10.9.0.0/26', peer: 'hub' },
  { id: 'archive', kind: 'record', source: '10.0.0.64/26', destination: '10.9.0.64/26', peer: 'hub' },
];

const associations = [
  { id: 'old-tx', path: 'primary', direction: 'tx', epoch: 1, traffic: ['alerts', 'archive'], until: 40, replayWidth: 4 },
  { id: 'old-rx', path: 'primary', direction: 'rx', epoch: 1, traffic: ['alerts', 'archive'], until: 40, replayWidth: 4 },
  { id: 'new-tx', path: 'primary', direction: 'tx', epoch: 2, traffic: ['alerts', 'archive'], until: 90, replayWidth: 4 },
  { id: 'new-rx', path: 'primary', direction: 'rx', epoch: 2, traffic: ['alerts', 'archive'], until: 90, replayWidth: 4 },
  { id: 'fb-tx', path: 'fallback', direction: 'tx', epoch: 1, traffic: ['alerts'], until: 90, replayWidth: 4 },
  { id: 'fb-rx', path: 'fallback', direction: 'rx', epoch: 1, traffic: ['alerts'], until: 90, replayWidth: 4 },
];

const initialSides = [
  { id: 'i1', at: 0, association: 'old-tx', side: 'local', gate: 'send' },
  { id: 'i2', at: 0, association: 'old-tx', side: 'remote', gate: 'receive' },
  { id: 'i3', at: 0, association: 'old-rx', side: 'local', gate: 'receive' },
  { id: 'i4', at: 0, association: 'old-rx', side: 'remote', gate: 'send' },
  { id: 'i5', at: 0, association: 'fb-tx', side: 'local', gate: 'send' },
  { id: 'i6', at: 0, association: 'fb-tx', side: 'remote', gate: 'receive' },
  { id: 'i7', at: 0, association: 'fb-rx', side: 'local', gate: 'receive' },
  { id: 'i8', at: 0, association: 'fb-rx', side: 'remote', gate: 'send' },
];

// 新代按两端“陆续”确认：本地先放行，远端稍后才确认。
const peerViews = [
  { id: 'v1', at: 5, association: 'new-tx', side: 'local', gate: 'send' },
  { id: 'v2', at: 6, association: 'new-rx', side: 'local', gate: 'receive' },
  { id: 'v3', at: 7, association: 'new-rx', side: 'remote', gate: 'send' },
  { id: 'v4', at: 20, association: 'new-tx', side: 'remote', gate: 'receive' },
];

function feeds(overrides = {}) {
  return {
    traffic,
    associations,
    initialSides,
    peerViews,
    packets: [],
    ...overrides,
  };
}

function flowOf(simulator, flow) {
  return simulator.describeFlow(flow, simulator.scheduler.gates.now);
}

test('回程可能走另一个端点：只确认回程不能让出站业务通过', () => {
  const simulator = new Simulator(feeds());
  simulator.scheduler.at(10);
  // new-rx 两端已确认，但 new-tx 只确认了本地发送。
  const decision = simulator.scheduler.schedule('alerts');
  assert.notEqual(decision.active?.key, 'primary@2');
  const pending = simulator.scheduler.sendStatus('primary@2', 'alerts');
  assert.equal(pending.state, 'pending');
  assert.deepEqual(
    pending.missing.flatMap((item) => item.missing.map((gap) => gap.side + '/' + gap.gate)),
    ['remote/receive'],
  );
  // 回程本身是健康的事实，但只能用于展示。
  assert.equal(pending.returnStatus.state, 'green');
});

test('旧代在过渡期只延续原业务范围，不继承给只批准告警的线路', () => {
  const simulator = new Simulator(feeds());
  simulator.scheduler.at(10);

  const alerts = flowOf(simulator, 'alerts');
  assert.equal(alerts.active, 'primary@1');
  assert.deepEqual(alerts.standby, ['fallback@1']);

  const archive = flowOf(simulator, 'archive');
  assert.equal(archive.active, 'primary@1');
  assert.deepEqual(archive.outOfScope, ['fallback@1']);
  assert.deepEqual(archive.standby, []);
});

test('新代两端确认后切到新代，旧代只做健康备用', () => {
  const simulator = new Simulator(feeds());
  simulator.scheduler.at(25);
  const decision = simulator.scheduler.schedule('archive');
  assert.equal(decision.active.key, 'primary@2');
  const alerts = simulator.scheduler.schedule('alerts');
  assert.equal(alerts.active.key, 'primary@2');
  assert.ok(alerts.standby.some((status) => status.key === 'primary@1'));
});

test('故障切换保留实际可用线路，档案不会落到只批准告警的路径', () => {
  const simulator = new Simulator(feeds({
    peerViews: [
      ...peerViews,
      { id: 'v9', at: 30, association: 'new-tx', side: 'remote', gate: 'withdrawn' },
    ],
  }));
  simulator.scheduler.at(31);
  const archive = flowOf(simulator, 'archive');
  assert.equal(archive.active, 'primary@1');
  assert.deepEqual(archive.outOfScope, ['fallback@1']);
  assert.ok(!archive.active.startsWith('fallback'));

  // 旧代过期后，档案没有可继承的线路，必须暂挂而不是走 alerts 线路。
  simulator.scheduler.at(41);
  const expired = flowOf(simulator, 'archive');
  assert.equal(expired.active, null);
  const alerts = flowOf(simulator, 'alerts');
  assert.equal(alerts.active, 'fallback@1');
});

test('紧急停用让方向立即关闭，同代另一方向与旧代事实各自独立', () => {
  const scenario = normalizeScenario(feeds({
    peerViews: [{ id: 'x1', at: 3, association: 'old-tx', side: 'remote', gate: 'lost' }],
  }));
  const simulator = new Simulator(feeds({
    peerViews: [{ id: 'x1', at: 3, association: 'old-tx', side: 'remote', gate: 'lost' }],
  }));
  simulator.scheduler.at(4);
  const tx = simulator.scheduler.directions().find((item) => item.association === 'old-tx');
  assert.equal(tx.allowed, false);
  assert.equal(tx.revoked, true);
  const rx = simulator.scheduler.directions().find((item) => item.association === 'old-rx');
  assert.equal(rx.allowed, true);
  assert.equal(scenario.associations.get('old-rx').direction, 'rx');
});

test('值班员视图区分已生效方向、待确认方向与已送达事实', () => {
  const simulator = new Simulator(feeds({
    packets: [
      { id: 'q1', at: 8, association: 'old-rx', flow: 'alerts', seq: 1, auth: true, message: 'alarm-01' },
    ],
  }));
  simulator.deliverUntil(10);
  const view = simulator.watch(10);
  const established = view.establishedDirections.map((item) => item.association);
  assert.ok(established.includes('old-rx'));
  assert.ok(!established.includes('new-tx'));
  const waiting = view.awaitingConfirmation.map((item) => item.association);
  assert.ok(waiting.includes('new-tx'));
  assert.deepEqual(view.delivered.map((item) => item.message), ['alarm-01']);
});
