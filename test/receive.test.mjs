import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulator } from '../src/simulator.mjs';

const traffic = [
  { id: 'alerts', kind: 'alarm', source: '10.0.0.0/26', destination: '10.9.0.0/26', peer: 'hub' },
];

const associations = [
  { id: 'old-rx', path: 'primary', direction: 'rx', epoch: 1, traffic: ['alerts'], until: 50, replayWidth: 4 },
  { id: 'old-tx', path: 'primary', direction: 'tx', epoch: 1, traffic: ['alerts'], until: 50, replayWidth: 4 },
  { id: 'new-rx', path: 'primary', direction: 'rx', epoch: 2, traffic: ['alerts'], until: 90, replayWidth: 4 },
  { id: 'new-tx', path: 'primary', direction: 'tx', epoch: 2, traffic: ['alerts'], until: 90, replayWidth: 4 },
];

const initialSides = [
  { id: 's1', at: 0, association: 'old-rx', side: 'local', gate: 'receive' },
  { id: 's2', at: 0, association: 'old-rx', side: 'remote', gate: 'send' },
  { id: 's3', at: 0, association: 'old-tx', side: 'local', gate: 'send' },
  { id: 's4', at: 0, association: 'old-tx', side: 'remote', gate: 'receive' },
  { id: 's5', at: 0, association: 'new-rx', side: 'local', gate: 'receive' },
  { id: 's6', at: 0, association: 'new-rx', side: 'remote', gate: 'send' },
  { id: 's7', at: 0, association: 'new-tx', side: 'local', gate: 'send' },
  { id: 's8', at: 0, association: 'new-tx', side: 'remote', gate: 'receive' },
];

function simulation(packets, overrides = {}) {
  return new Simulator({
    traffic,
    associations,
    initialSides,
    peerViews: [],
    packets,
    ...overrides,
  });
}

function results(receiver, association) {
  return receiver.report().results.filter((item) => item.association === association);
}

test('认证失败的报文不能作为新的业务交付，即使序号在窗内', () => {
  const simulator = simulation([
    { id: 'a1', at: 1, association: 'old-rx', flow: 'alerts', seq: 5, auth: true, message: 'alarm-01' },
    { id: 'a2', at: 2, association: 'old-rx', flow: 'alerts', seq: 6, auth: false, message: 'alarm-02' },
    { id: 'a3', at: 3, association: 'old-rx', flow: 'alerts', seq: 7, auth: true, message: 'alarm-03' },
  ]);
  simulator.deliverUntil(3);
  const report = simulator.receiver.report();
  const [first, bad, third] = results(simulator.receiver, 'old-rx');
  assert.equal(first.status, 'accepted');
  assert.equal(bad.status, 'unauthenticated');
  assert.equal(third.status, 'accepted');
  assert.deepEqual(report.deliveries.map((item) => item.message), ['alarm-01', 'alarm-03']);
});

test('窗内乱序报文可接收；已收过的同序号是重传；早于窗口的不能作为新交付', () => {
  const simulator = simulation([
    { id: 'b1', at: 1, association: 'old-rx', flow: 'alerts', seq: 10, auth: true, message: 'alarm-10' },
    { id: 'b2', at: 2, association: 'old-rx', flow: 'alerts', seq: 8, auth: true, message: 'alarm-08' },
    { id: 'b3', at: 3, association: 'old-rx', flow: 'alerts', seq: 10, auth: true, message: 'alarm-10' },
    { id: 'b4', at: 4, association: 'old-rx', flow: 'alerts', seq: 6, auth: true, message: 'alarm-06' },
    { id: 'b5', at: 5, association: 'old-rx', flow: 'alerts', seq: 11, auth: true, message: 'alarm-11' },
  ]);
  simulator.deliverUntil(5);
  const outcomes = results(simulator.receiver, 'old-rx');
  assert.deepEqual(outcomes.map((item) => item.status), ['accepted', 'accepted', 'duplicate', 'stale', 'accepted']);
  assert.match(outcomes[1].reason, /窗内乱序/);
  assert.equal(outcomes[2].duplicateOf, 'b1');
  assert.deepEqual(
    simulator.receiver.report().deliveries.map((item) => item.message),
    ['alarm-10', 'alarm-08', 'alarm-11'],
  );
});

test('同一序号出现在另一代关联不构成重复，但同一业务消息只交付一次', () => {
  const simulator = simulation([
    { id: 'c1', at: 1, association: 'old-rx', flow: 'alerts', seq: 3, auth: true, message: 'alarm-01' },
    { id: 'c2', at: 2, association: 'new-rx', flow: 'alerts', seq: 3, auth: true, message: 'alarm-01' },
    { id: 'c3', at: 3, association: 'new-rx', flow: 'alerts', seq: 4, auth: true, message: 'alarm-02' },
  ]);
  simulator.deliverUntil(3);
  const old = results(simulator.receiver, 'old-rx');
  const fresh = results(simulator.receiver, 'new-rx');
  assert.equal(old[0].status, 'accepted');
  assert.equal(fresh[0].status, 'accepted');
  assert.equal(fresh[0].outcome, 'business-duplicate');
  assert.equal(fresh[0].duplicateOf, 'c1');
  assert.equal(fresh[1].outcome, 'delivered');
  assert.deepEqual(
    simulator.receiver.report().deliveries.map((item) => item.message),
    ['alarm-01', 'alarm-02'],
  );
});

test('告警跨路径重发时按发送身份与消息号辨认最终交付', () => {
  const trafficTwoPeers = [
    ...traffic,
    { id: 'branch', kind: 'alarm', source: '10.0.0.0/26', destination: '10.9.0.0/26', peer: 'relay' },
  ];
  const simulator = new Simulator({
    traffic: trafficTwoPeers,
    associations: [
      ...associations,
      { id: 'fb-rx', path: 'fallback', direction: 'rx', epoch: 1, traffic: ['branch'], until: 90, replayWidth: 4 },
      { id: 'fb-tx', path: 'fallback', direction: 'tx', epoch: 1, traffic: ['branch'], until: 90, replayWidth: 4 },
    ],
    initialSides: [
      ...initialSides,
      { id: 'f1', at: 0, association: 'fb-rx', side: 'local', gate: 'receive' },
      { id: 'f2', at: 0, association: 'fb-rx', side: 'remote', gate: 'send' },
      { id: 'f3', at: 0, association: 'fb-tx', side: 'local', gate: 'send' },
      { id: 'f4', at: 0, association: 'fb-tx', side: 'remote', gate: 'receive' },
    ],
    peerViews: [],
    packets: [
      { id: 'd1', at: 1, association: 'old-rx', flow: 'alerts', seq: 1, auth: true, message: 'alarm-01' },
      { id: 'd2', at: 2, association: 'fb-rx', flow: 'branch', seq: 1, auth: true, message: 'alarm-01' },
    ],
  });
  simulator.deliverUntil(2);
  const report = simulator.receiver.report();
  // 不同远端是不同发送身份，同号消息应各算一次交付。
  assert.deepEqual(report.deliveries.map((item) => item.sender), [
    'hub|10.0.0.0/26',
    'relay|10.0.0.0/26',
  ]);
  assert.equal(report.stats.delivered, 2);
});

test('入站关联未获双端确认时，报文只能记为不可交付', () => {
  const simulator = simulation([
    { id: 'e1', at: 1, association: 'new-rx', flow: 'alerts', seq: 1, auth: true, message: 'alarm-01' },
  ], {
    peerViews: [
      { id: 'v1', at: 1, association: 'new-rx', side: 'remote', gate: 'withdrawn' },
    ],
  });
  simulator.deliverUntil(1);
  const [outcome] = results(simulator.receiver, 'new-rx');
  assert.equal(outcome.status, 'ineligible');
  assert.match(outcome.reason, /撤销/);
  assert.equal(simulator.receiver.report().stats.delivered, 0);
});

test('旧代过期后，新报文只经新代交付', () => {
  const simulator = simulation([
    { id: 'g1', at: 45, association: 'old-rx', flow: 'alerts', seq: 20, auth: true, message: 'alarm-20' },
    { id: 'g2', at: 46, association: 'new-rx', flow: 'alerts', seq: 20, auth: true, message: 'alarm-20' },
  ], {
    associations: associations.map((row) =>
      row.id === 'old-rx' ? { ...row, until: 40 } : row),
  });
  simulator.deliverUntil(46);
  const old = results(simulator.receiver, 'old-rx');
  const fresh = results(simulator.receiver, 'new-rx');
  assert.equal(old[0].status, 'ineligible');
  assert.match(old[0].reason, /过期/);
  assert.equal(fresh[0].outcome, 'delivered');
});
