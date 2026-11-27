import { DEFAULT_RPC_PORT } from '../utils/validation.js';
import { runKubectl, type RunKubectlOptions } from './kubectl.js';

export interface GarageStatusNode {
  id: string;
  hostname: string;
  address: string;
  zone: string;
  capacity: string;
  alive: boolean;
}

export interface GarageStatusSummary {
  nodes: GarageStatusNode[];
  raw: string;
}

export async function execGarage(
  namespace: string,
  podName: string,
  garageArgs: string[],
  options?: RunKubectlOptions,
): Promise<string> {
  const res = await runKubectl(
    [
      '-n',
      namespace,
      'exec',
      podName,
      '--',
      '/garage',
      '-c',
      '/etc/garage.toml',
      ...garageArgs,
    ],
    {
      timeoutMs: options?.timeoutMs ?? 20_000,
      ...options,
    },
  );
  return res.stdout;
}

/**
 * Parses output of `/garage node id` which looks like:
 * `0123456789abcdef...@10.42.0.15:3901` or just `0123456789abcdef...`
 */
export function parseGarageNodeId(raw: string): string {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{16,64})(?:@|$)/i);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(
    `No se pudo extraer el ID de nodo de Garage desde la salida: "${raw.trim()}"`,
  );
}

export async function getGarageNodeId(
  namespace: string,
  podName: string,
): Promise<string> {
  const out = await execGarage(namespace, podName, ['node', 'id', '-q']).catch(
    () => execGarage(namespace, podName, ['node', 'id']),
  );
  return parseGarageNodeId(out);
}

export async function connectGarageNode(
  namespace: string,
  fromPodName: string,
  targetNodeId: string,
  targetHostOrIp: string,
  rpcPort = DEFAULT_RPC_PORT,
): Promise<string> {
  return execGarage(namespace, fromPodName, [
    'node',
    'connect',
    `${targetNodeId}@${targetHostOrIp}:${rpcPort}`,
  ]);
}

export function parseGarageLayoutVersion(raw: string): number {
  // Matches "Current cluster layout version: 2" or "Cluster layout version: 1"
  const currentMatch = raw.match(/layout\s+version\s*:\s*(\d+)/i);
  if (currentMatch?.[1]) {
    return Number.parseInt(currentMatch[1], 10);
  }
  // If staged version line is shown: "garage layout apply --version 2"
  const applyMatch = raw.match(/layout\s+apply\s+--version\s+(\d+)/i);
  if (applyMatch?.[1]) {
    return Math.max(0, Number.parseInt(applyMatch[1], 10) - 1);
  }
  return 0;
}

export async function getGarageLayoutVersion(
  namespace: string,
  podName: string,
): Promise<number> {
  const out = await execGarage(namespace, podName, ['layout', 'show']);
  return parseGarageLayoutVersion(out);
}

export async function assignGarageLayout(
  namespace: string,
  podName: string,
  params: {
    nodeId: string;
    zone: string;
    capacity: string;
  },
): Promise<string> {
  return execGarage(namespace, podName, [
    'layout',
    'assign',
    '-z',
    params.zone,
    '-c',
    params.capacity,
    params.nodeId,
  ]);
}

export async function removeGarageLayoutNode(
  namespace: string,
  podName: string,
  nodeId: string,
): Promise<string> {
  return execGarage(namespace, podName, ['layout', 'remove', nodeId]);
}

export async function applyGarageLayout(
  namespace: string,
  podName: string,
  nextVersion: number,
): Promise<string> {
  return execGarage(namespace, podName, [
    'layout',
    'apply',
    '--version',
    String(nextVersion),
  ]);
}

export function parseGarageStatus(raw: string): GarageStatusSummary {
  const nodes: GarageStatusNode[] = [];
  let inHealthySection = true;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/FAILED\s+NODES|DISCONNECTED/i.test(line)) {
      inHealthySection = false;
      continue;
    }
    if (/HEALTHY\s+NODES/i.test(line)) {
      inHealthySection = true;
      continue;
    }
    if (line.startsWith('====') || /^ID\s+Hostname/i.test(line)) {
      continue;
    }

    const cols = line.split(/\s+/);
    if (cols.length >= 3 && /^[a-f0-9]{8,64}$/i.test(cols[0] ?? '')) {
      const id = cols[0]!;
      const hostname = cols[1] ?? '-';
      const address = cols[2] ?? '-';
      const zone = cols[4] ?? cols[3] ?? '-';
      const capacity = cols[5] ?? '-';
      nodes.push({
        id,
        hostname,
        address,
        zone,
        capacity,
        alive: inHealthySection,
      });
    }
  }

  return { nodes, raw };
}

export async function getGarageStatus(
  namespace: string,
  podName: string,
): Promise<GarageStatusSummary> {
  const raw = await execGarage(namespace, podName, ['status']);
  return parseGarageStatus(raw);
}

/**
 * Checks `/garage worker list` output to determine whether there are still
 * queued/active sync/rebalance items (non-zero Tranq / Queue counts on resync workers).
 */
export function parseGaragePendingSyncItems(workerListRaw: string): number {
  let pending = 0;
  for (const rawLine of workerListRaw.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^TID\s+/i.test(line) || line.startsWith('===')) continue;
    // Only count data/metadata resync or block/partition transfer workers
    if (!/resync|rebalance|block|sync|scrub/i.test(line)) continue;

    // Columns typically: TID | State | Errors | Consec | LastError | Tranquility | Freeform | Queue
    // Match `Busy` state or explicit pending numbers like "12 left" / "queue: 5" / trailing integer > 0
    if (/\bBusy\b/i.test(line)) {
      pending += 1;
      continue;
    }
    const queueMatch = line.match(/\b(\d+)\s+(?:queued|left|pending)\b/i);
    if (queueMatch?.[1]) {
      pending += Number.parseInt(queueMatch[1], 10);
    }
  }
  return pending;
}

export async function getGaragePendingSyncItems(
  namespace: string,
  podName: string,
): Promise<{ pending: number; raw: string }> {
  const raw = await execGarage(namespace, podName, ['worker', 'list']);
  return {
    pending: parseGaragePendingSyncItems(raw),
    raw,
  };
}
