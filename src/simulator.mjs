// 可在本地反复替换输入的发收演练。
//
// 不调用系统工具、不建立套接字、不构造加密报文；所有“发收”都是对资料对象
// 的内存重放：
//   - 关联方向为 tx 的报文进入发送闸门，只有已证实可发的双端线路才实发，
//     其余记为待发；
//   - 关联方向为 rx 的报文进入模拟接收端，按该关联自己的一代做序号与业务判定。
// 替换来源会重新装载一份完整场景，旧场景的调度器与接收端状态不会残留。
// 原始资料刻意不写回磁盘。

import { readFeed, listFeeds } from './data.mjs';
import { normalizeScenario } from './scenario.mjs';
import { Scheduler } from './schedule.mjs';
import { Sender } from './send.mjs';
import { Receiver } from './receive.mjs';

const FEED_NAMES = ['traffic', 'associations', 'initialSides', 'peerViews', 'packets'];

export class Simulator {
  constructor(feeds) {
    this.feeds = {};
    for (const name of FEED_NAMES) this.feeds[name] = structuredClone(feeds[name] ?? []);
    this.rebuild();
  }

  static async load(readFeedFn = readFeed) {
    const feeds = {};
    for (const name of FEED_NAMES) feeds[name] = await readFeedFn(name);
    return new Simulator(feeds);
  }

  feed(name) {
    this.#requireFeed(name);
    return structuredClone(this.feeds[name]);
  }

  #requireFeed(name) {
    if (!FEED_NAMES.includes(name)) {
      throw new Error('未知来源 ' + name + '，可用：' + FEED_NAMES.join('、'));
    }
  }

  // 用调用方给的对象重建整个演练场景。未出现的来源保持原样。
  replace(feeds) {
    for (const name of Object.keys(feeds)) {
      this.#requireFeed(name);
      if (!Array.isArray(feeds[name])) throw new Error(name + ' 必须是记录数组');
      this.feeds[name] = structuredClone(feeds[name]);
    }
    return this.rebuild();
  }

  // 整体替换五个来源，供反复导入协商与链路事件使用。
  replaceAll(feeds) {
    for (const name of FEED_NAMES) {
      if (!Array.isArray(feeds[name])) throw new Error('replaceAll 缺少来源 ' + name);
    }
    return this.replace(feeds);
  }

  // 追加或覆盖单条记录。同一来源里 id 相同即替换，否则追加。
  upsert(name, row) {
    this.#requireFeed(name);
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('记录必须是对象');
    }
    if (typeof row.id !== 'string' || row.id.length === 0) {
      throw new Error('记录必须带非空 id');
    }
    const rows = this.feeds[name];
    const index = rows.findIndex((item) => item.id === row.id);
    if (index === -1) rows.push(structuredClone(row));
    else rows[index] = structuredClone(row);
    return this.rebuild();
  }

  remove(name, id) {
    this.#requireFeed(name);
    const rows = this.feeds[name];
    const index = rows.findIndex((item) => item.id === id);
    if (index === -1) return false;
    rows.splice(index, 1);
    this.rebuild();
    return true;
  }

  // 删除后若场景不再完整，恢复原记录，避免把演练留在半截状态。
  removeIfValid(name, id) {
    this.#requireFeed(name);
    const rows = this.feeds[name];
    const index = rows.findIndex((item) => item.id === id);
    if (index === -1) return { removed: false, simulator: this };
    const [row] = rows.splice(index, 1);
    try {
      return { removed: true, simulator: this.rebuild() };
    } catch (error) {
      rows.splice(index, 0, row);
      this.rebuild();
      throw error;
    }
  }

  async reload(readFeedFn = readFeed) {
    const feeds = {};
    for (const name of FEED_NAMES) feeds[name] = await readFeedFn(name);
    return this.replaceAll(feeds);
  }

  rebuild() {
    this.scenario = normalizeScenario(this.feeds);
    this.scheduler = new Scheduler(this.scenario);
    this.sender = new Sender(this.scenario, this.scheduler);
    this.receiver = new Receiver(this.scenario, this.scheduler);
    this.replayed = new Set();
    return this;
  }

  plan(at = 0) {
    this.scheduler.at(at);
    return this.scheduler.matrix();
  }

  // 重放到 at 时刻：发送方向的报文过发送闸门，接收方向的报文进模拟接收端。
  // 已经处理过的报文不会重复处理，便于反复推进时间。
  deliverUntil(at) {
    const sendStart = this.sender.results.length;
    const receiveStart = this.receiver.results.length;
    const packets = this.scenario.packets
      .filter((packet) => packet.at <= at && !this.replayed.has(packet.id))
      .sort((a, b) => a.at - b.at);
    for (const packet of packets) {
      this.scheduler.at(packet.at);
      this.replayed.add(packet.id);
      const association = this.scenario.associations.get(packet.association);
      if (association.direction === 'tx') this.sender.send(packet);
      else this.receiver.ingest(packet);
    }
    this.scheduler.at(at);
    return {
      send: this.sender.results.slice(sendStart),
      receive: this.receiver.results.slice(receiveStart),
    };
  }

  runAll() {
    return this.deliverUntil(latestTime(this));
  }

  report(at = this.scheduler.gates.now) {
    this.scheduler.at(at);
    return {
      now: at,
      plan: this.scheduler.matrix(),
      directions: this.scheduler.directions(),
      flows: [...this.scenario.traffic.keys()].map((flowId) => this.describeFlow(flowId, at)),
      send: this.sender.report(),
      receive: this.receiver.report(),
      audit: this.scheduler.gates.audit,
    };
  }

  describeFlow(flowId, at = this.scheduler.gates.now) {
    this.scheduler.at(at);
    const decision = this.scheduler.schedule(flowId);
    const traffic = this.scenario.traffic.get(flowId);
    return {
      flow: flowId,
      kind: traffic.kind,
      peer: traffic.peer,
      primary: decision.primary,
      active: decision.active?.key ?? null,
      standby: decision.standby.map((status) => status.key),
      waiting: decision.waiting.map((status) => ({ lane: status.key, reason: status.reason, missing: status.missing })),
      withdrawn: decision.withdrawn.map((status) => ({ lane: status.key, reason: status.reason })),
      outOfScope: decision.outOfScope.map((status) => status.key),
      routed: decision.routed,
      unrouted: !decision.routed,
      returnPaths: decision.returnPaths,
      delivered: this.receiver.report().deliveries
        .filter((item) => item.flow === flowId)
        .map((item) => ({
          sender: item.sender,
          message: item.message,
          path: item.path,
          epoch: item.epoch,
          association: item.association,
          packet: item.packet,
        })),
    };
  }

  // 值班员视图：已生效方向、须等新确认的方向、暂挂业务、实际送达事实。
  watch(at = this.scheduler.gates.now) {
    this.scheduler.at(at);
    const directions = this.scheduler.directions();
    const flows = [...this.scenario.traffic.keys()].map((flowId) => this.describeFlow(flowId, at));
    return {
      now: at,
      establishedDirections: directions.filter((item) => item.allowed)
        .map((item) => ({
          association: item.association,
          direction: item.direction,
          path: item.path,
          epoch: item.epoch,
          role: item.role,
        })),
      awaitingConfirmation: directions.filter((item) => !item.allowed && !item.revoked && !item.expired)
        .map((item) => ({
          association: item.association,
          direction: item.direction,
          path: item.path,
          epoch: item.epoch,
          role: item.role,
          reason: item.reason,
          missing: item.missing,
        })),
      withdrawnDirections: directions.filter((item) => item.revoked || item.expired)
        .map((item) => ({
          association: item.association,
          direction: item.direction,
          path: item.path,
          epoch: item.epoch,
          role: item.role,
          reason: item.reason,
        })),
      heldFlows: flows.filter((flow) => flow.active === null && !flow.unrouted)
        .map((flow) => ({ flow: flow.flow, waiting: flow.waiting })),
      unroutedFlows: flows.filter((flow) => flow.unrouted)
        .map((flow) => ({
          flow: flow.flow,
          reason: '没有任何关联在发送侧涵盖该业务流，也没有声明允许的远端',
        })),
      delivered: this.receiver.report().deliveries,
      sent: this.sender.report().sent,
      held: this.sender.report().held,
    };
  }
}

export function latestTime(simulator) {
  return Math.max(
    ...simulator.scenario.packets.map((packet) => packet.at),
    ...simulator.scenario.peerViews.map((view) => view.at),
    ...simulator.scenario.initialSides.map((side) => side.at),
    0
  );
}

export async function loadSimulator(readFeedFn = readFeed) {
  return Simulator.load(readFeedFn);
}

export { listFeeds, readFeed, FEED_NAMES };
