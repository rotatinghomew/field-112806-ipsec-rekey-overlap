#!/usr/bin/env node
// 本地发收演练命令行。用法：
//   node src/cli.mjs plan [--at 12]
//   node src/cli.mjs run [--until 20]
//   node src/cli.mjs flows [--at 20]
//   node src/cli.mjs directions [--at 20]
//   node src/cli.mjs receive [--until 20]
//   node src/cli.mjs watch [--at 20]
//   node src/cli.mjs show <traffic|associations|initialSides|peerViews|packets>
//   node src/cli.mjs upsert <来源> '<JSON 记录>' [--at 20] [--run]
//   node src/cli.mjs remove <来源> <id> [--at 20] [--run]
// 输入目录用 --data <目录> 指定；默认读取仓库内 data/。
// upsert / remove 只影响本次进程内的演练，不改写资料文件。

import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Simulator, latestTime } from './simulator.mjs';

const FEEDS = ['traffic', 'associations', 'initialSides', 'peerViews', 'packets'];

function usage() {
  return [
    '用法：node src/cli.mjs <命令> [参数] [--data <目录>]',
    '  plan [--at <时间>]          输出该时刻的调度矩阵',
    '  run [--until <时间>]        重放报文，输出发送、接收与业务状态',
    '  flows [--at <时间>]         输出每个业务流的生效线路、备用与挂起原因',
    '  directions [--at <时间>]    输出每条关联方向的双端闸门',
    '  receive [--until <时间>]    只输出接收统计、交付与逐条结论',
    '  watch [--at <时间>]         值班员视图：生效方向、待确认方向、暂挂业务',
    '  show <来源>                 输出某个来源的原始记录',
    '  upsert <来源> \'<JSON>\'     在本次运行中替换或追加一条记录（不写回文件）',
    '  remove <来源> <id>          在本次运行中删除一条记录（不写回文件）',
    '来源：' + FEEDS.join('、'),
  ].join('\n');
}

function argValue(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  if (index === argv.length - 1) throw new Error(name + ' 需要一个值');
  return argv[index + 1];
}

function stripOptions(argv) {
  const result = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (['--data', '--at', '--until'].includes(argv[index])) { index += 1; continue; }
    result.push(argv[index]);
  }
  return result;
}

function parseTime(value, label, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(label + ' 必须是非负数字：' + value);
  }
  return number;
}

async function readDirectory(directory) {
  const dir = resolve(directory);
  const files = await readdir(dir);
  const feeds = {};
  for (const name of FEEDS) {
    if (!files.includes(name + '.ndjson')) throw new Error(dir + ' 缺少 ' + name + '.ndjson');
    const text = await readFile(resolve(dir, name + '.ndjson'), 'utf8');
    feeds[name] = text.trimEnd().split('\n').filter(Boolean).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(name + ' 第 ' + String(index + 1) + ' 行无法解析', { cause: error });
      }
    });
  }
  return feeds;
}

function describeMatrix(matrix) {
  return {
    时刻: matrix.now,
    线路: matrix.lanes.map((lane) => lane.key),
    业务: matrix.cells.map((cell) => ({
      业务流: cell.flow,
      生效线路: cell.active ?? '（暂挂：没有双端证实线路）',
      健康备用: cell.standby.length ? cell.standby : '无',
      挂起: cell.pending.map((status) => ({ 线路: status.key, 原因: status.reason })),
      已撤销或过期: cell.withdrawn.map((status) => ({ 线路: status.key, 原因: status.reason })),
      业务选择器不涵盖: cell.outOfScope.map((status) => status.key),
    })),
  };
}

function describeDirections(simulator) {
  return simulator.scheduler.directions().map((item) => ({
    关联: item.association,
    线路: item.path + ' 第 ' + String(item.epoch) + ' 代',
    方向: item.direction,
    两端可承接: item.allowed,
    原因: item.reason,
    业务: item.traffic,
    闸门: item.gates,
  }));
}

function describeFlows(simulator, at) {
  return [...simulator.scenario.traffic.keys()].map((flow) => {
    const described = simulator.describeFlow(flow, at);
    return {
      业务流: described.flow,
      类型: described.kind,
      远端: described.peer,
      主用线路: described.primary ?? '（无涵盖线路）',
      生效线路: described.active ?? (described.unrouted ? '（无涵盖线路）' : '（暂挂：没有双端证实线路）'),
      健康备用: described.standby,
      业务选择器不涵盖: described.outOfScope,
      挂起: described.waiting.map((status) => ({ 线路: status.lane, 原因: status.reason })),
      已撤销或过期: described.withdrawn.map((status) => ({ 线路: status.lane, 原因: status.reason })),
      已交付: described.delivered.map((item) => ({
        发送身份: item.sender,
        消息号: item.message,
        线路: item.path + ' 第 ' + String(item.epoch) + ' 代',
        关联: item.association,
        报文: item.packet,
      })),
    };
  });
}

function describeSend(report) {
  return {
    已实发: report.sent.map((item) => ({
      报文: item.id,
      时刻: item.at,
      线路: item.path + ' 第 ' + String(item.epoch) + ' 代',
      关联: item.association,
      业务: item.flow,
      序号: item.seq,
    })),
    待发: report.held.map((item) => ({
      报文: item.id,
      时刻: item.at,
      关联: item.association,
      业务: item.flow,
      原因: item.reason,
    })),
  };
}

function describeReceive(report) {
  return {
    接收统计: report.stats,
    已交付业务消息: report.deliveries.map((item) => ({
      发送身份: item.sender,
      消息号: item.message,
      业务: item.flow,
      线路: item.path + ' 第 ' + String(item.epoch) + ' 代',
      关联: item.association,
      报文: item.packet,
      序号: item.seq,
    })),
    逐条结论: report.results.map((result) => ({
      报文: result.id,
      时刻: result.at,
      关联: result.association,
      序号: result.seq,
      结论: result.status,
      交付: result.outcome ?? null,
      说明: result.reason,
      重复于: result.duplicateOf ?? null,
      接受窗: result.windowAfter ?? result.windowBefore ?? null,
    })),
    各关联接收状态: report.receiveStates,
  };
}

function describeRun(simulator, at) {
  const report = simulator.report(at);
  return {
    时刻: at,
    发送端: describeSend(report.send),
    接收端: describeReceive(report.receive),
    业务状态: describeFlows(simulator, at),
    已生效方向: report.directions.filter((item) => item.allowed).map((item) => item.association),
    待确认方向: report.directions
      .filter((item) => !item.allowed && !item.revoked && !item.expired)
      .map((item) => ({ 关联: item.association, 方向: item.direction, 原因: item.reason })),
    已撤销或过期方向: report.directions
      .filter((item) => item.revoked || item.expired)
      .map((item) => ({ 关联: item.association, 方向: item.direction, 原因: item.reason })),
  };
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

export async function main(argv = process.argv.slice(2)) {
  const args = stripOptions(argv);
  if (args.length === 0 || ['help', '--help', '-h'].includes(args[0])) {
    console.log(usage());
    return 0;
  }
  const directory = argValue(argv, '--data', new URL('../data/', import.meta.url).pathname);
  const feeds = await readDirectory(directory);
  const command = args[0];
  const simulator = new Simulator(feeds);
  const at = parseTime(argValue(argv, '--at'), '--at', 0);
  const until = parseTime(argValue(argv, '--until'), '--until', latestTime(simulator));

  if (command === 'show') {
    const name = args[1];
    if (!FEEDS.includes(name)) throw new Error('未知来源 ' + name + '，可用：' + FEEDS.join('、'));
    print(feeds[name]);
    return 0;
  }

  if (command === 'upsert' || command === 'remove') {
    const name = args[1];
    if (!FEEDS.includes(name)) throw new Error('未知来源 ' + name + '，可用：' + FEEDS.join('、'));
    if (command === 'upsert') {
      const row = JSON.parse(args[2] ?? '');
      if (row === null || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string') {
        throw new Error('upsert 的记录必须带字符串 id');
      }
      const index = feeds[name].findIndex((item) => item.id === row.id);
      if (index === -1) feeds[name].push(row);
      else feeds[name][index] = row;
    } else {
      const index = feeds[name].findIndex((item) => item.id === args[2]);
      if (index === -1) throw new Error('来源 ' + name + ' 中没有 ' + args[2]);
      feeds[name].splice(index, 1);
    }
    const replaced = new Simulator(feeds);
    if (argv.includes('--run')) {
      replaced.deliverUntil(latestTime(replaced));
      print(describeRun(replaced, latestTime(replaced)));
    } else {
      replaced.scheduler.at(at);
      print(describeMatrix(replaced.scheduler.matrix()));
    }
    return 0;
  }

  if (command === 'plan') {
    simulator.scheduler.at(at);
    print(describeMatrix(simulator.scheduler.matrix()));
    return 0;
  }
  if (command === 'directions') {
    simulator.scheduler.at(at);
    print(describeDirections(simulator));
    return 0;
  }
  if (command === 'flows') {
    simulator.scheduler.at(at);
    print(describeFlows(simulator, at));
    return 0;
  }
  if (command === 'receive') {
    simulator.deliverUntil(until);
    print(describeReceive(simulator.receiver.report()));
    return 0;
  }
  if (command === 'run') {
    simulator.deliverUntil(until);
    print(describeRun(simulator, until));
    return 0;
  }
  if (command === 'watch') {
    const watchAt = at > 0 ? at : until;
    simulator.deliverUntil(watchAt);
    const view = simulator.watch(watchAt);
    print({
      时刻: view.now,
      已生效方向: view.establishedDirections,
      待确认方向: view.awaitingConfirmation,
      已撤销或过期方向: view.withdrawnDirections,
      暂挂业务: view.heldFlows,
      无涵盖线路业务: view.unroutedFlows,
      已实发: view.sent.map((item) => ({
        报文: item.id,
        线路: item.lane,
        业务: item.flow,
        序号: item.seq,
      })),
      待发: view.held.map((item) => ({ 报文: item.id, 关联: item.association, 业务: item.flow, 原因: item.reason })),
      已交付业务消息: view.delivered.map((item) => ({
        发送身份: item.sender,
        消息号: item.message,
        业务: item.flow,
        线路: item.path + ' 第 ' + String(item.epoch) + ' 代',
        报文: item.packet,
      })),
    });
    return 0;
  }
  throw new Error('未知命令 ' + command + '\n' + usage());
}

if (process.argv[1] && new URL(import.meta.url).pathname === resolve(process.argv[1])) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
