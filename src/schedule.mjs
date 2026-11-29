// 按业务范围求“已证实可发”的双端路径。
//
// “可发”只取决于发送方向：站点本端已放行发送，且对端已确认接收。两条之一
// 缺失都算未证实；单端显示隧道已连接不足以让业务流量通过。回程可能走另一个
// 端点，因此回程确认单独列出，不能拿来冒充发方向已证实，也不能因为发方向
// 已证实就推断回程可用。
//
// 线路按 path + epoch 归组。旧代过渡只延续它原本批准的业务流：一条只批准
// alerts 的线路不会因为另一方向批准了 archive 就继承 archive。

import { GateResolver } from './gates.mjs';

export function laneKey(association) {
  return association.path + '@' + String(association.epoch);
}

export class Scheduler {
  constructor(scenario) {
    this.scenario = scenario;
    this.gates = new GateResolver(scenario);
    this.lanes = new Map();
    const pathOrder = new Map();
    for (const association of scenario.associations.values()) {
      if (!pathOrder.has(association.path)) pathOrder.set(association.path, pathOrder.size);
      const key = laneKey(association);
      if (!this.lanes.has(key)) {
        this.lanes.set(key, { key, path: association.path, epoch: association.epoch, tx: [], rx: [] });
      }
      this.lanes.get(key)[association.direction].push(association);
    }
    this.pathOrder = pathOrder;
    for (const lane of this.lanes.values()) {
      lane.tx.sort((a, b) => a.id.localeCompare(b.id));
      lane.rx.sort((a, b) => a.id.localeCompare(b.id));
    }
    // 线路顺序：路径首次出现顺序，同一路径上新代优先。
    this.laneOrder = [...this.lanes.values()].sort((a, b) =>
      this.pathOrder.get(a.path) - this.pathOrder.get(b.path) || b.epoch - a.epoch);
    // 业务流的主用线路：按线路顺序第一条发送侧涵盖该业务流的线路。
    this.primaryLane = new Map();
    for (const flowId of scenario.traffic.keys()) {
      const candidates = this.laneOrder.filter((lane) =>
        lane.tx.some((association) => association.traffic.includes(flowId)));
      if (candidates.length > 0) this.primaryLane.set(flowId, candidates[0].key);
    }
  }

  at(time) {
    this.gates.advanceTo(time);
    return this;
  }

  // 某条线路对业务流的发送状态。
  // state: green 可发 / pending 等确认 / scope 发送侧业务选择器不涵盖 / no-tx 无发送关联
  sendStatus(key, flowId) {
    const lane = this.lanes.get(key);
    const flow = this.scenario.traffic.get(flowId);
    const base = {
      key,
      path: lane?.path ?? null,
      epoch: lane?.epoch ?? null,
      flow: flowId,
      direction: 'tx',
      tx: lane?.tx.map((association) => association.id) ?? [],
      rx: lane?.rx.map((association) => association.id) ?? [],
    };
    if (!lane) return { ...base, state: 'no-tx', reason: '未知线路 ' + key, missing: [], gate: null };
    if (!flow) return { ...base, state: 'scope', reason: '未知业务流 ' + flowId, missing: [], gate: null };
    if (lane.tx.length === 0) {
      return { ...base, state: 'no-tx', reason: '线路 ' + lane.path + ' 第 ' + String(lane.epoch) + ' 代没有发送方向关联', missing: [], gate: null };
    }
    const scoped = lane.tx.filter((association) => association.traffic.includes(flowId));
    if (scoped.length === 0) {
      return {
        ...base,
        state: 'scope',
        reason:
          '线路 ' + lane.path + ' 第 ' + String(lane.epoch) + ' 代的发送业务选择器只包含 ' +
          [...new Set(lane.tx.flatMap((association) => association.traffic))].join('、') +
          '，不包含 ' + flowId,
        missing: [],
        gate: null,
      };
    }
    const missing = [];
    const reasons = [];
    let allowed = false;
    let withdrawn = false;
    for (const association of scoped) {
      const verdict = this.gates.direction(association.id, 'tx');
      if (verdict.allowed) allowed = true;
      else {
        if (verdict.revoked || verdict.expired) withdrawn = true;
        missing.push({ association: association.id, direction: 'tx', missing: verdict.missing, reason: verdict.reason });
        reasons.push(verdict.reason);
      }
    }
    // 回程只作展示，不参与“可发”判断。
    const returnStatus = this.returnStatus(lane, flowId);
    return {
      ...base,
      state: allowed ? 'green' : 'pending',
      reason: allowed ? null : reasons.join('；'),
      missing,
      withdrawn,
      gate: allowed ? 'both-ends-confirmed' : (withdrawn ? 'withdrawn-or-expired' : 'awaiting-confirmation'),
      returnStatus,
      // 同线路上其他发送关联若未涵盖该业务流，也明确列出来，避免把旧代原方向
      // 之外的业务误认为已继承。
      otherTx: lane.tx.filter((association) => !association.traffic.includes(flowId))
        .map((association) => association.id),
    };
  }

  // 回程（站点接收方向）在该线路上的状态，仅供值班员查看。
  returnStatus(lane, flowId) {
    if (!lane || lane.rx.length === 0) {
      return { state: 'no-rx', reason: '线路没有接收方向关联', rx: [] };
    }
    const scoped = lane.rx.filter((association) => association.traffic.includes(flowId));
    if (scoped.length === 0) {
      return {
        state: 'scope',
        reason: '回程业务选择器不包含 ' + flowId,
        rx: lane.rx.map((association) => association.id),
      };
    }
    const missing = [];
    for (const association of scoped) {
      const verdict = this.gates.direction(association.id, 'rx');
      if (!verdict.allowed) missing.push({ association: association.id, reason: verdict.reason });
    }
    return {
      state: missing.length === 0 ? 'green' : 'pending',
      reason: missing.length === 0 ? null : missing.map((item) => item.reason).join('；'),
      missing,
      rx: scoped.map((association) => association.id),
    };
  }

  // 接收端在入站关联上能否接收该业务流：只看该关联自身的接收方向双端确认、
  // 有效期和业务选择器，不要求同一线路的发送方向仍然可用。
  receiveStatus(associationId, flowId) {
    const association = this.scenario.associations.get(associationId);
    if (!association) {
      return { allowed: false, reason: '未知关联 ' + associationId, missing: [] };
    }
    if (association.direction !== 'rx') {
      return {
        allowed: false,
        reason: '关联 ' + associationId + ' 是站点出站方向，不能作为入站接收',
        missing: [],
      };
    }
    if (!association.traffic.includes(flowId)) {
      return {
        allowed: false,
        reason: '关联 ' + associationId + ' 的业务选择器不包含 ' + flowId,
        missing: [],
      };
    }
    const verdict = this.gates.direction(associationId, 'rx');
    return {
      allowed: verdict.allowed,
      reason: verdict.reason,
      missing: verdict.missing,
      gate: verdict.allowed ? 'both-ends-confirmed' : 'awaiting-confirmation',
    };
  }

  schedule(flowId) {
    if (!this.scenario.traffic.has(flowId)) {
      throw new Error('未知业务流 ' + flowId);
    }
    const lanes = this.laneOrder.map((lane) => this.sendStatus(lane.key, flowId));
    const usable = lanes.filter((status) => status.state === 'green');
    const primaryKey = this.primaryLane.get(flowId) ?? null;
    const active = usable.find((status) => status.key === primaryKey) ?? usable[0] ?? null;
    return {
      flow: flowId,
      kind: this.scenario.traffic.get(flowId).kind,
      active,
      standby: usable.filter((status) => status.key !== active?.key),
      waiting: lanes.filter((status) => status.state === 'pending' && !status.withdrawn),
      withdrawn: lanes.filter((status) => status.state === 'pending' && status.withdrawn),
      outOfScope: lanes.filter((status) => status.state === 'scope' || status.state === 'no-tx'),
      primary: primaryKey,
      routed: usable.length > 0,
      // 回程状态不参与发方向调度，但会影响值班员对整条业务是否双向健康的判断。
      returnPaths: lanes.map((status) => ({
        lane: status.key,
        state: status.returnStatus?.state ?? 'unknown',
        reason: status.returnStatus?.reason ?? null,
        rx: status.returnStatus?.rx ?? [],
      })),
    };
  }

  assertDeliverable(flowId) {
    const decision = this.schedule(flowId);
    if (!decision.active) {
      const detail = decision.waiting.map((status) => status.key + ': ' + status.reason).join('；');
      throw new Error('业务流 ' + flowId + ' 当前没有已证实可发的双端线路' + (detail ? '（' + detail + '）' : ''));
    }
    return decision;
  }

  matrix() {
    const flows = [...this.scenario.traffic.keys()];
    return {
      now: this.gates.now,
      flows,
      lanes: this.laneOrder.map((lane) => ({
        key: lane.key,
        path: lane.path,
        epoch: lane.epoch,
        tx: lane.tx.map((association) => association.id),
        rx: lane.rx.map((association) => association.id),
      })),
      cells: flows.map((flowId) => {
        const decision = this.schedule(flowId);
        return {
          flow: flowId,
          primary: decision.primary,
          active: decision.active?.key ?? null,
          standby: decision.standby.map((status) => status.key),
          routed: decision.routed,
          sendStatuses: decision.active
            ? [decision.active, ...decision.standby, ...decision.waiting, ...decision.withdrawn]
            : [...decision.waiting, ...decision.withdrawn, ...decision.outOfScope],
          pending: decision.waiting,
          withdrawn: decision.withdrawn,
          outOfScope: decision.outOfScope,
          returnPaths: decision.returnPaths,
        };
      }),
    };
  }

  directions() {
    return [...this.scenario.associations.values()].map((association) => {
      const verdict = this.gates.direction(association.id, association.direction);
      return {
        association: association.id,
        path: association.path,
        epoch: association.epoch,
        direction: association.direction,
        role: verdict.role,
        allowed: verdict.allowed,
        reason: verdict.reason,
        missing: verdict.missing,
        revoked: verdict.revoked === true,
        expired: verdict.expired === true,
        traffic: association.traffic,
        until: association.until,
        gates: this.gates.state(association.id),
      };
    });
  }
}
