// 接收端重放：只把“接收方向已获双端确认”且认证成功的报文作为新的业务交付。
//
// 序号判定按接收关联自己的一代：
//   - 窗口是 [最高已收序号 - replayWidth + 1, 最高已收序号]，共 replayWidth 个序号；
//   - 落在窗口内、未收过的序号是乱序接收；
//   - 已收过的序号是重复；
//   - 低于窗口下界的序号不能作为新的业务交付。
// 窗内乱序的报文，若携带的业务消息号与已交付的相同，按业务重复处理；
// 若不同，则作为新的业务交付。认证在序号判定之前：认证失败的报文即使序号
// 落在窗内或曾经出现过，也不能作为新的业务交付。
// 相同的报文序号出现另一代关联上不算重复；另一个方向或另一条线路上重发的
// 同一条告警也不算重复，最终以同一发送身份 + 消息号辨认业务交付。

const COUNTED_STATUSES = new Set(['accepted', 'duplicate', 'stale', 'unauthenticated', 'ineligible']);

export class Receiver {
  constructor(scenario, scheduler) {
    this.scenario = scenario;
    this.scheduler = scheduler;
    this.receiveState = new Map();
    this.deliveries = new Map();
    this.results = [];
    this.stats = { delivered: 0, accepted: 0, duplicate: 0, stale: 0, unauthenticated: 0, ineligible: 0 };
    this.packetOrder = new Map();
    scenario.packets.forEach((packet, index) => this.packetOrder.set(packet.id, index));
  }

  #stateFor(associationId) {
    if (!this.receiveState.has(associationId)) {
      this.receiveState.set(associationId, {
        acked: new Set(),
        seqPackets: new Map(),
        maxSeq: null,
        accepted: 0,
        duplicate: 0,
        stale: 0,
        unauthenticated: 0,
        ineligible: 0,
      });
    }
    return this.receiveState.get(associationId);
  }

  // 已收序号集合的窗口：以最高已收序号为上界。未收过任何序号时为 null。
  #window(association, state) {
    if (state.maxSeq === null) return null;
    return { low: Math.max(0, state.maxSeq - association.replayWidth + 1), high: state.maxSeq };
  }

  #record(result) {
    this.results.push(result);
    this.stats[result.status] += 1;
    if (COUNTED_STATUSES.has(result.status)) {
      this.#stateFor(result.association)[result.status] += 1;
    }
    return result;
  }

  ingest(packet) {
    const association = this.scenario.associations.get(packet.association);
    const flow = this.scenario.traffic.get(packet.flow);
    const state = this.#stateFor(packet.association);
    const base = {
      id: packet.id,
      at: packet.at,
      association: packet.association,
      path: association.path,
      epoch: association.epoch,
      flow: packet.flow,
      seq: packet.seq,
      auth: packet.auth,
      message: packet.message,
    };
    const seen = state.acked.has(packet.seq);
    // 认证、资格都不满足时，序号窗只用于说明，不推进。
    const window = this.#window(association, state);

    if (!packet.auth) {
      return this.#record({
        ...base,
        status: 'unauthenticated',
        reason: '认证未通过，不作为新的业务交付',
        duplicateOf: seen ? state.seqPackets.get(packet.seq) : null,
        note: seen ? '该序号在本关联上曾收过，但本条认证失败，仍按认证失败处理' : null,
        windowBefore: window,
      });
    }

    if (association.direction !== 'rx') {
      return this.#record({
        ...base,
        status: 'ineligible',
        reason: '关联 ' + association.id + ' 是站点出站方向，不能作为接收端的入站业务交付',
        duplicateOf: null,
        windowBefore: window,
      });
    }

    const lane = this.scheduler.receiveStatus(packet.association, packet.flow);
    if (!lane.allowed) {
      return this.#record({
        ...base,
        status: 'ineligible',
        reason:
          '关联 ' + packet.association + ' 第 ' + String(association.epoch) + ' 代当前不能接收业务流 ' +
          packet.flow + '：' + lane.reason,
        duplicateOf: null,
        windowBefore: window,
      });
    }

    if (seen) {
      return this.#record({
        ...base,
        status: 'duplicate',
        reason: '序号 ' + String(packet.seq) + ' 已在本关联第 ' + String(association.epoch) + ' 代收过',
        duplicateOf: state.seqPackets.get(packet.seq),
        windowBefore: window,
      });
    }

    if (window !== null && packet.seq < window.low) {
      return this.#record({
        ...base,
        status: 'stale',
        reason:
          '序号 ' + String(packet.seq) + ' 早于接受窗 [' + String(window.low) + ', ' + String(window.high) + ']',
        duplicateOf: null,
        windowBefore: window,
      });
    }

    // 认证通过、序号可接收。推进本代序号状态。
    const outOfOrder = window !== null && packet.seq < window.high;
    state.acked.add(packet.seq);
    state.seqPackets.set(packet.seq, packet.id);
    state.maxSeq = state.maxSeq === null ? packet.seq : Math.max(state.maxSeq, packet.seq);
    const after = this.#window(association, state);
    // 同一序号在另一代关联上出现不构成重复；这里只记录事实供查看。
    const sameSeqElsewhere = this.#packetsWithSeq(packet.seq)
      .filter((item) => item.association !== packet.association);

    const identity = deliveryKey(flow, packet.message);
    const prior = this.deliveries.get(identity);
    if (prior) {
      return this.#record({
        ...base,
        status: 'accepted',
        outcome: 'business-duplicate',
        reason:
          '认证成功、序号可接收' + (outOfOrder ? '（窗内乱序）' : '') +
          '，但业务消息 ' + packet.message + ' 已由 ' + prior.packet + ' 经 ' + prior.association + ' 交付',
        duplicateOf: prior.packet,
        windowBefore: window,
        windowAfter: after,
      });
    }

    const delivery = {
      identity,
      sender: flow.peer + '|' + flow.selectors.map((selector) => selector.local.text).join(','),
      message: packet.message,
      flow: packet.flow,
      kind: flow.kind,
      packet: packet.id,
      association: packet.association,
      path: association.path,
      epoch: association.epoch,
      at: packet.at,
      seq: packet.seq,
    };
    this.deliveries.set(identity, delivery);
    this.stats.delivered += 1;
    return this.#record({
      ...base,
      status: 'accepted',
      outcome: 'delivered',
      delivery,
      reason:
        '认证成功，序号 ' + String(packet.seq) + ' 可接收' + (outOfOrder ? '（窗内乱序）' : ''),
      duplicateOf: null,
      sameSeqElsewhere,
      windowBefore: window,
      windowAfter: after,
    });
  }

  #packetsWithSeq(seq) {
    return this.scenario.packets
      .filter((item) => item.seq === seq)
      .map((item) => ({ packet: item.id, association: item.association, at: item.at, message: item.message }));
  }

  report() {
    return {
      now: this.scheduler.gates.now,
      stats: { ...this.stats },
      deliveries: [...this.deliveries.values()],
      results: this.results,
      receiveStates: Object.fromEntries(
        [...this.receiveState.entries()].map(([id, state]) => [id, {
          maxSeq: state.maxSeq,
          acked: [...state.acked].sort((a, b) => a - b),
          seqPackets: Object.fromEntries([...state.seqPackets.entries()].sort((a, b) => a[0] - b[0])),
          accepted: state.accepted,
          duplicate: state.duplicate,
          stale: state.stale,
          unauthenticated: state.unauthenticated,
          ineligible: state.ineligible,
        }])
      ),
    };
  }
}

// 同一发送身份（准许远端 + 本站源网段）与消息号视为同一条业务消息。
export function deliveryKey(flow, message) {
  return flow.peer + '|' + flow.selectors.map((selector) => selector.local.text).join(',') + '|' + message;
}
