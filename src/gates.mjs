// 双端转发门模型。
//
// 单端观察（initialSides / peerViews）只能说明一个端点的数据面闸门。
// 一条关联可承载某个方向，必须同时满足两端的事实：
//   站点经该关联发出的报文，远端要能接收：site.send === true 且 remote.receive === true
//   站点经该关联收到的报文，站点要能接收：site.receive === true 且 remote.send === true
// 任意一端出现 with withdrawn / lost，该端所有闸门关闭。
// 新代被一端确认，不代表另一端也确认；这里不做推断。

export const OPEN_GATES = new Set(['send', 'receive']);

function requiredGate(direction, side) {
  if (direction === 'tx') return side === 'local' ? 'send' : 'receive';
  return side === 'local' ? 'receive' : 'send';
}

export class GateResolver {
  constructor(scenario) {
    this.scenario = scenario;
    this.states = new Map();
    this.audit = [];
    const initial = scenario.initialSides
      .map((row, order) => ({ ...row, order, source: 'initial' }))
      .sort(compareViewRows);
    const views = scenario.peerViews
      .map((row, order) => ({ ...row, order, source: 'view' }))
      .sort(compareViewRows);
    this.queue = mergeByTime(initial, views);
    this.now = 0;
  }

  // 推进到时刻 at，逐条应用不晚于 at 的状态记录。
  advanceTo(at) {
    while (this.queue.length > 0 && this.queue[0].at <= at) {
      const row = this.queue.shift();
      this.now = Math.max(this.now, row.at);
      this.#apply(row);
    }
    this.now = Math.max(this.now, at);
  }

  #stateFor(association) {
    if (!this.states.has(association)) {
      this.states.set(association, {
        local: { send: false, receive: false },
        remote: { send: false, receive: false },
        revoked: { local: false, remote: false },
        events: [],
      });
    }
    return this.states.get(association);
  }

  #apply(row) {
    const state = this.#stateFor(row.association);
    const side = state[row.side];
    const before = { ...side };
    if (row.gate === 'lost' || row.gate === 'withdrawn') {
      // 紧急停用与撤销都让该端立即停止收发；后续记录不能把它悄悄恢复，
      // 必须换一条新关联重新证明。
      state.revoked[row.side] = true;
      side.send = false;
      side.receive = false;
    } else if (OPEN_GATES.has(row.gate)) {
      side[row.gate] = true;
    } else {
      side.send = false;
      side.receive = false;
    }
    state.events.push({
      at: row.at,
      source: row.source,
      id: row.id,
      kind: row.kind ?? null,
      gate: row.gate,
      side: row.side,
      before,
      after: { ...side },
    });
    this.audit.push({
      at: row.at,
      association: row.association,
      side: row.side,
      gate: row.gate,
      kind: row.kind ?? null,
      source: row.source,
      id: row.id,
    });
  }

  state(association) {
    const state = this.states.get(association);
    if (!state) {
      return {
        local: { send: false, receive: false },
        remote: { send: false, receive: false },
        revoked: { local: false, remote: false },
        events: [],
      };
    }
    return state;
  }

  // 判断某方向当下是否两端承接。
  direction(association, direction, at = this.now) {
    const assoc = this.scenario.associations.get(association);
    if (!assoc) {
      return { allowed: false, reason: '未知关联 ' + association, missing: [] };
    }
    if (at > assoc.until) {
      return {
        allowed: false,
        reason: '关联 ' + association + ' 有效期截至 ' + String(assoc.until) + '，已过期',
        missing: [],
        expired: true,
      };
    }
    const state = this.state(association);
    const role = assoc.direction === 'tx' ? 'egress' : 'ingress';
    if (state.revoked.local || state.revoked.remote) {
      const sides = [
        state.revoked.local ? 'local' : null,
        state.revoked.remote ? 'remote' : null,
      ].filter(Boolean);
      return {
        allowed: false,
        reason: '关联 ' + association + ' 已被 ' + sides.join('/') + ' 撤销',
        missing: [],
        revoked: true,
      };
    }
    const localOk = state.local[requiredGate(assoc.direction, 'local')];
    const remoteOk = state.remote[requiredGate(assoc.direction, 'remote')];
    if (localOk && remoteOk) {
      return { allowed: true, reason: null, missing: [], role };
    }
    const missing = [];
    if (!localOk) missing.push({ side: 'local', gate: requiredGate(assoc.direction, 'local') });
    if (!remoteOk) missing.push({ side: 'remote', gate: requiredGate(assoc.direction, 'remote') });
    return {
      allowed: false,
      reason:
        '关联 ' + association + ' 的 ' + (role === 'egress' ? '出站' : '入站') +
        '方向缺 ' + missing.map((item) => item.side + '/' + item.gate).join('、') + ' 确认',
      missing,
      role,
    };
  }
}

function compareViewRows(a, b) {
  if (a.at !== b.at) return a.at - b.at;
  const ai = a.source === 'initial' ? 0 : 1;
  const bi = b.source === 'initial' ? 0 : 1;
  if (ai !== bi) return ai - bi;
  return a.order - b.order;
}

function mergeByTime(initial, views) {
  const all = [...initial, ...views];
  all.sort(compareViewRows);
  return all;
}
