import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulator } from '../src/simulator.mjs';

const base = {
  traffic: [
    { id: 'alerts', kind: 'alarm', source: '10.0.0.0/26', destination: '10.9.0.0/26', peer: 'hub' },
  ],
  associations: [
    { id: 't1', path: 'primary', direction: 'tx', epoch: 1, traffic: ['alerts'], until: 30, replayWidth: 4 },
    { id: 'r1', path: 'primary', direction: 'rx', epoch: 1, traffic: ['alerts'], until: 30, replayWidth: 4 },
  ],
  initialSides: [
    { id: 'i1', at: 0, association: 't1', side: 'local', gate: 'send' },
    { id: 'i2', at: 0, association: 't1', side: 'remote', gate: 'receive' },
    { id: 'i3', at: 0, association: 'r1', side: 'local', gate: 'receive' },
    { id: 'i4', at: 0, association: 'r1', side: 'remote', gate: 'send' },
  ],
  peerViews: [],
  packets: [
    { id: 'p1', at: 3, association: 't1', flow: 'alerts', seq: 1, auth: true, message: 'alarm-01' },
    { id: 'p2', at: 4, association: 'r1', flow: 'alerts', seq: 1, auth: true, message: 'alarm-01' },
  ],
};

test('发送端只放行双端证实的线路，接收端单独接收入站报文', () => {
  const simulator = new Simulator(base);
  const delta = simulator.deliverUntil(5);
  assert.deepEqual(delta.send.map((item) => item.id), ['p1']);
  assert.deepEqual(delta.receive.map((item) => item.id), ['p2']);
  assert.equal(simulator.sender.report().sent.length, 1);
  assert.equal(simulator.receiver.report().stats.delivered, 1);
  assert.deepEqual(simulator.receiver.report().deliveries.map((item) => item.message), ['alarm-01']);
});

test('发送端把未证实线路上的业务记为待发，不产生送达事实', () => {
  const simulator = new Simulator({
    ...base,
    peerViews: [{ id: 'v1', at: 1, association: 't1', side: 'remote', gate: 'withdrawn' }],
  });
  simulator.deliverUntil(5);
  const held = simulator.sender.report().held;
  assert.deepEqual(held.map((item) => item.id), ['p1']);
  assert.match(held[0].reason, /撤销|未获双端证实/);
  assert.equal(simulator.receiver.report().stats.delivered, 1);
});

test('替换来源会清空旧场景的调度与接收状态', () => {
  const simulator = new Simulator(base);
  simulator.deliverUntil(5);
  assert.equal(simulator.receiver.report().stats.delivered, 1);

  simulator.replace({
    packets: [
      { id: 'p3', at: 2, association: 'r1', flow: 'alerts', seq: 9, auth: true, message: 'alarm-09' },
    ],
  });
  assert.equal(simulator.receiver.report().stats.delivered, 0);
  simulator.deliverUntil(5);
  assert.deepEqual(simulator.receiver.report().deliveries.map((item) => item.message), ['alarm-09']);
});

test('upsert 与 remove 可反复替换协商与链路事件', () => {
  const simulator = new Simulator(base);
  simulator.upsert('peerViews', {
    id: 'v2', at: 2, association: 't1', side: 'remote', gate: 'lost',
  });
  simulator.scheduler.at(5);
  assert.equal(simulator.scheduler.sendStatus('primary@1', 'alerts').state, 'pending');

  assert.equal(simulator.remove('peerViews', 'v2'), true);
  simulator.scheduler.at(5);
  assert.equal(simulator.scheduler.sendStatus('primary@1', 'alerts').state, 'green');

  simulator.upsert('associations', {
    id: 't2', path: 'primary', direction: 'tx', epoch: 2, traffic: ['alerts'], until: 60, replayWidth: 4,
  });
  simulator.upsert('associations', {
    id: 'r2', path: 'primary', direction: 'rx', epoch: 2, traffic: ['alerts'], until: 60, replayWidth: 4,
  });
  simulator.upsert('peerViews', { id: 'n1', at: 6, association: 't2', side: 'local', gate: 'send' });
  simulator.upsert('peerViews', { id: 'n2', at: 7, association: 't2', side: 'remote', gate: 'receive' });
  simulator.upsert('peerViews', { id: 'n3', at: 8, association: 'r2', side: 'local', gate: 'receive' });
  simulator.upsert('peerViews', { id: 'n4', at: 9, association: 'r2', side: 'remote', gate: 'send' });
  simulator.scheduler.at(10);
  assert.equal(simulator.scheduler.sendStatus('primary@2', 'alerts').state, 'green');
});

test('删除会破坏资料完整性的记录时恢复原状并报错', () => {
  const simulator = new Simulator(base);
  assert.throws(() => simulator.removeIfValid('associations', 'r1'));
  assert.equal(simulator.feed('associations').length, 2);
  simulator.scheduler.at(5);
  assert.equal(simulator.scheduler.sendStatus('primary@1', 'alerts').state, 'green');
});

test('资料校验拒绝无方向的业务流和重复 id', () => {
  assert.throws(() => new Simulator({
    ...base,
    associations: [
      { id: 't1', path: 'primary', direction: 'tx', epoch: 1, traffic: ['alerts'], until: 30, replayWidth: 4 },
    ],
    initialSides: [
      { id: 'i1', at: 0, association: 't1', side: 'local', gate: 'send' },
      { id: 'i2', at: 0, association: 't1', side: 'remote', gate: 'receive' },
    ],
  }), /只有单向关联/);

  assert.throws(() => new Simulator({
    ...base,
    initialSides: [
      ...base.initialSides,
      { id: 'i1', at: 0, association: 't1', side: 'local', gate: 'send' },
    ],
  }), /重复/);
});

test('关联有效期到期后不再作为可发线路', () => {
  const simulator = new Simulator(base);
  simulator.scheduler.at(31);
  assert.equal(simulator.scheduler.sendStatus('primary@1', 'alerts').state, 'pending');
  assert.match(simulator.scheduler.sendStatus('primary@1', 'alerts').reason, /有效期截至 30/);
});
