// 演练输入校验与场景装载。所有判断都在顺序重放时于内存中进行，
// 不接触真实隧道、密钥或报文构造。

export class ScenarioError extends Error {}

const DIRECTIONS = new Set(['tx', 'rx']);
const GATES = new Set(['receive', 'send', 'withdrawn', 'lost']);
const SIDES = new Set(['local', 'remote']);
const KINDS = new Set(['recovery', 'grant', 'revoke']);

export function isIPv4(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

function prefixLength(value) {
  if (!Number.isInteger(value) || value < 0 || value > 32) {
    throw new ScenarioError('前缀长度必须是 0 到 32 的整数：' + value);
  }
  return value;
}

export function ipv4ToInt(value) {
  if (!isIPv4(value)) throw new ScenarioError('不是合法的 IPv4 地址：' + value);
  return value.split('.').reduce((acc, part) => (acc * 256) + Number(part), 0);
}

function parseCidr(value, label) {
  if (typeof value !== 'string') throw new ScenarioError(label + ' 必须是 CIDR 字符串');
  const [address, length, extra] = value.split('/');
  if (extra !== undefined || length === undefined) {
    throw new ScenarioError(label + ' 必须是 CIDR 字符串：' + value);
  }
  if (!isIPv4(address)) throw new ScenarioError(label + ' 的地址无效：' + value);
  const size = prefixLength(Number(length));
  const mask = size === 0 ? 0 : (0xFFFFFFFF << (32 - size)) >>> 0;
  const network = (ipv4ToInt(address) & mask) >>> 0;
  if (network !== ipv4ToInt(address)) {
    throw new ScenarioError(label + ' 必须使用网络地址：' + value);
  }
  return { text: value, network, mask, size };
}

export function cidrContains(cidr, address) {
  return ((ipv4ToInt(address) & cidr.mask) >>> 0) === cidr.network;
}

export function intToIPv4(value) {
  return [24, 16, 8, 0].map((shift) => String((value >>> shift) & 255)).join('.');
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ScenarioError(label + ' 必须是非空字符串');
  }
  return value;
}

function nonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new ScenarioError(label + ' 必须是非负整数');
  }
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new ScenarioError(label + ' 必须是正整数');
  }
  return value;
}

function trafficSelectorsAt(selectors, owner) {
  if (!Array.isArray(selectors) || selectors.length === 0) {
    throw new ScenarioError(owner + ' 至少需要一个 selector');
  }
  return selectors.map((selector, index) => {
    const label = owner + ' selector[' + String(index) + ']';
    if (selector === null || typeof selector !== 'object' || Array.isArray(selector)) {
      throw new ScenarioError(label + ' 必须是对象');
    }
    return {
      local: parseCidr(selector.local, label + '.local'),
      remote: parseCidr(selector.remote, label + '.remote'),
    };
  });
}

function trafficSelectors(row) {
  // 业务资料既可以是 {source, destination, peer} 的导出格式，也可以显式给出
  // 更细的 selectors。缺省时把 source/destination 视为唯一的一对选择器。
  const selectors = row.selectors ?? (
    row.source !== undefined || row.destination !== undefined
      ? [{ local: row.source, remote: row.destination }]
      : undefined
  );
  if (selectors === undefined) {
    throw new ScenarioError('traffic/' + row.id + ' 至少需要一个 selector（或 source/destination）');
  }
  return trafficSelectorsAt(selectors, 'traffic/' + row.id);
}

export function normalizeTraffic(rows) {
  const traffic = new Map();
  for (const row of rows) {
    const id = nonEmptyString(row.id, 'traffic.id');
    if (traffic.has(id)) throw new ScenarioError('traffic 中重复的业务 id：' + id);
    if (typeof row.kind !== 'string' || row.kind.length === 0) {
      throw new ScenarioError('traffic/' + id + ' 缺少 kind');
    }
    traffic.set(id, {
      id,
      kind: row.kind,
      peer: nonEmptyString(row.peer, 'traffic/' + id + '.peer'),
      selectors: trafficSelectors(row),
    });
  }
  return traffic;
}

export function normalizeAssociations(rows) {
  const associations = new Map();
  for (const row of rows) {
    const id = nonEmptyString(row.id, 'associations.id');
    if (associations.has(id)) throw new ScenarioError('associations 中重复的关联 id：' + id);
    if (!DIRECTIONS.has(row.direction)) {
      throw new ScenarioError('associations/' + id + ' 的 direction 无效');
    }
    if (!Array.isArray(row.traffic) || row.traffic.length === 0) {
      throw new ScenarioError('associations/' + id + ' 至少需要一条业务流');
    }
    const trafficIds = row.traffic.map((value) => nonEmptyString(value, 'associations/' + id + '.traffic'));
    if (new Set(trafficIds).size !== trafficIds.length) {
      throw new ScenarioError('associations/' + id + ' 的业务流有重复');
    }
    associations.set(id, {
      id,
      path: nonEmptyString(row.path, 'associations/' + id + '.path'),
      direction: row.direction,
      epoch: nonNegativeInteger(row.epoch, 'associations/' + id + '.epoch'),
      traffic: trafficIds,
      selectors: row.selectors === undefined ? null : trafficSelectorsAt(row.selectors, 'associations/' + id),
      until: nonNegativeInteger(row.until, 'associations/' + id + '.until'),
      replayWidth: positiveInteger(row.replayWidth, 'associations/' + id + '.replayWidth'),
    });
  }
  return associations;
}

function normalizeViewRow(row, prefix) {
  const id = nonEmptyString(row.id, prefix + '.id');
  if (!SIDES.has(row.side)) throw new ScenarioError(prefix + '/' + id + ' 的 side 无效');
  if (!GATES.has(row.gate)) throw new ScenarioError(prefix + '/' + id + ' 的 gate 无效');
  return {
    id,
    at: nonNegativeInteger(row.at, prefix + '/' + id + '.at'),
    association: nonEmptyString(row.association, prefix + '/' + id + '.association'),
    side: row.side,
    gate: row.gate,
    kind: row.kind,
  };
}

export function normalizePeerViews(rows) {
  const views = [];
  const ids = new Set();
  for (const row of rows) {
    const view = normalizeViewRow(row, 'peerViews');
    if (ids.has(view.id)) throw new ScenarioError('peerViews 中重复的 id：' + view.id);
    ids.add(view.id);
    const revoked = view.gate === 'withdrawn' || view.gate === 'lost';
    if (!KINDS.has(view.kind)) {
      // 旧导出格式只给 gate；此时按 gate 推断事件类型。
      view.kind = revoked ? 'revoke' : 'recovery';
    }
    if (revoked && view.kind !== 'revoke') {
      throw new ScenarioError('peerViews/' + view.id + '：' + view.gate + ' 只能作为撤销');
    }
    if (!revoked && view.kind === 'revoke') {
      throw new ScenarioError('peerViews/' + view.id + '：revoke 只能对应 withdrawn 或 lost');
    }
    views.push(view);
  }
  return views;
}

export function normalizeInitialSides(rows) {
  const sides = [];
  const ids = new Set();
  for (const row of rows) {
    const side = normalizeViewRow(row, 'initialSides');
    if (ids.has(side.id)) throw new ScenarioError('initialSides 中重复的 id：' + side.id);
    ids.add(side.id);
    if (side.gate !== 'receive' && side.gate !== 'send') {
      throw new ScenarioError('initialSides/' + side.id + ' 的 gate 必须是 receive 或 send');
    }
    sides.push(side);
  }
  return sides;
}

export function normalizePackets(rows) {
  const packets = [];
  const ids = new Set();
  for (const row of rows) {
    const id = nonEmptyString(row.id, 'packets.id');
    if (ids.has(id)) throw new ScenarioError('packets 中重复的 id：' + id);
    ids.add(id);
    if (typeof row.auth !== 'boolean') {
      throw new ScenarioError('packets/' + id + ' 的 auth 必须是布尔值');
    }
    packets.push({
      id,
      at: nonNegativeInteger(row.at, 'packets/' + id + '.at'),
      association: nonEmptyString(row.association, 'packets/' + id + '.association'),
      flow: nonEmptyString(row.flow, 'packets/' + id + '.flow'),
      seq: nonNegativeInteger(row.seq, 'packets/' + id + '.seq'),
      auth: row.auth,
      message: nonEmptyString(row.message, 'packets/' + id + '.message'),
    });
  }
  return packets;
}

export function normalizeScenario(feeds) {
  const traffic = normalizeTraffic(feeds.traffic);
  const associations = normalizeAssociations(feeds.associations);
  for (const association of associations.values()) {
    for (const flow of association.traffic) {
      if (!traffic.has(flow)) {
        throw new ScenarioError('associations/' + association.id + ' 引用了未知业务流 ' + flow);
      }
    }
    // 关联若自带流量选择器，只允许落在它所声明业务流的网段范围内。
    // 档案回传的网段更窄，不能借用告警选择器夹带。
    for (const selector of association.selectors ?? []) {
      const covered = association.traffic.some((flowId) => {
        const flow = traffic.get(flowId);
        return flow.selectors.some((allowed) =>
          cidrContains(allowed.local, intToIPv4(selector.local.network)) &&
          cidrContains(allowed.remote, intToIPv4(selector.remote.network)) &&
          selector.local.size >= allowed.local.size &&
          selector.remote.size >= allowed.remote.size);
      });
      if (!covered) {
        throw new ScenarioError(
          'associations/' + association.id + ' 的流量选择器 ' +
          selector.local.text + '→' + selector.remote.text +
          ' 超出其声明业务流的范围'
        );
      }
    }
  }
  // 业务流可以暂时没有关联（演练中会出现尚无线路的业务），
  // 但一旦有关联声明它，就必须是 tx 与 rx 成对出现，否则无法形成双向线路。
  for (const flow of traffic.values()) {
    const capable = [...associations.values()].filter((association) => association.traffic.includes(flow.id));
    if (capable.length === 0) continue;
    const tx = capable.some((association) => association.direction === 'tx');
    const rx = capable.some((association) => association.direction === 'rx');
    if (!tx || !rx) {
      throw new ScenarioError('业务流 ' + flow.id + ' 只有单向关联，缺少 ' + (tx ? 'rx' : 'tx') + ' 方向');
    }
  }
  const initialSides = normalizeInitialSides(feeds.initialSides);
  const peerViews = normalizePeerViews(feeds.peerViews);
  const packets = normalizePackets(feeds.packets);
  for (const view of [...initialSides, ...peerViews]) {
    if (!associations.has(view.association)) {
      throw new ScenarioError('状态记录 ' + view.id + ' 引用了未知关联 ' + view.association);
    }
  }
  for (const packet of packets) {
    if (!associations.has(packet.association)) {
      throw new ScenarioError('packets/' + packet.id + ' 引用了未知关联 ' + packet.association);
    }
    if (!traffic.has(packet.flow)) {
      throw new ScenarioError('packets/' + packet.id + ' 引用了未知业务流 ' + packet.flow);
    }
  }
  return { traffic, associations, initialSides, peerViews, packets };
}

export async function loadScenario(readFeed) {
  return normalizeScenario({
    traffic: await readFeed('traffic'),
    associations: await readFeed('associations'),
    initialSides: await readFeed('initialSides'),
    peerViews: await readFeed('peerViews'),
    packets: await readFeed('packets'),
  });
}
