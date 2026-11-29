#!/usr/bin/env node
// 出站发送闸门。
//
// 发送端只能把业务放上“已证实可发的双端线路”：关联方向必须是 tx，
// 该线路发送侧业务选择器涵盖该业务流，且两端对发送与接收的确认都已到位。
// 否则报文记为待发，不进入任何隧道，也不算作已送达事实。
// 已发出的报文只证明本端按该线路放过流量，不能反过来证明另一端能收新代。
// 回程可能走另一个端点，所以发方向确认不包含回程状态。

import { laneKey } from './schedule.mjs';

export class Sender {
  constructor(scenario, scheduler) {
    this.scenario = scenario;
    this.scheduler = scheduler;
    this.results = [];
    this.sent = [];
    this.held = [];
  }

  send(packet) {
    const association = this.scenario.associations.get(packet.association);
    const base = {
      id: packet.id,
      at: packet.at,
      association: packet.association,
      lane: laneKey(association),
      path: association.path,
      epoch: association.epoch,
      flow: packet.flow,
      seq: packet.seq,
      message: packet.message,
      auth: packet.auth,
    };
    if (association.direction !== 'tx') {
      return this.#hold({
        ...base,
        status: 'held',
        reason: '关联 ' + association.id + ' 是站点入站方向，不能作为出站发送',
      });
    }
    const lane = this.scheduler.sendStatus(laneKey(association), packet.flow);
    if (lane.state !== 'green') {
      return this.#hold({
        ...base,
        status: 'held',
        reason:
          '线路 ' + association.path + ' 第 ' + String(association.epoch) + ' 代对业务流 ' +
          packet.flow + ' 未获双端证实：' + lane.reason,
      });
    }
    const result = {
      ...base,
      status: 'sent',
      outcome: 'sent',
      reason: '两端已确认发送/接收，发送侧业务选择器涵盖该业务流',
      returnState: lane.returnStatus?.state ?? 'unknown',
    };
    this.results.push(result);
    this.sent.push(result);
    return result;
  }

  #hold(result) {
    this.results.push(result);
    this.held.push(result);
    return result;
  }

  report() {
    return { sent: this.sent, held: this.held };
  }
}
