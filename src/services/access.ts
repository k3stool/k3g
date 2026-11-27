import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  GarageBucketInfo,
  GarageBucketKeyPermission,
  GarageClusterInfo,
  GarageExposureType,
  GarageKeyBucketPermission,
  GarageKeyInfo,
} from '../types/k8s.js';
import {
  DEFAULT_S3_PORT,
  validateBucketName,
  validateKeyName,
} from '../utils/validation.js';
import { execGarage } from './garageCli.js';
import { runKubectl, runKubectlJson } from './kubectl.js';
import {
  buildS3ServiceManifest,
  serializeManifestStream,
} from './manifests.js';
import {
  abortS3MultipartUpload,
  deleteS3Object,
  listS3MultipartUploads,
  listS3Objects,
  withClusterS3Endpoint,
} from './s3Client.js';

export function getActivePodName(cluster: GarageClusterInfo): string {
  const readyMember = cluster.members.find((m) => m.ready);
  if (readyMember) return readyMember.podName;
  if (cluster.paused) {
    throw new Error(
      `El clúster "${cluster.name}" está pausado. Reanúdalo primero para administrar buckets o claves.`,
    );
  }
  const fallback = cluster.members[0];
  if (!fallback) {
    throw new Error(`El clúster "${cluster.name}" no tiene pods disponibles.`);
  }
  return fallback.podName;
}

function parseHumanSizeToBytes(raw: string): number {
  const bytesParen = raw.match(/\((\d+)\s*B\)/i);
  if (bytesParen?.[1]) {
    return Number.parseInt(bytesParen[1], 10);
  }
  const match = raw.trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB|K|M|G|T)?$/i);
  if (!match) return 0;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return 0;
  const unit = (match[2] ?? 'B').toUpperCase();
  const mult: Record<string, number> = {
    B: 1,
    K: 1024,
    KB: 1000,
    KIB: 1024,
    M: 1024 ** 2,
    MB: 1000 ** 2,
    MIB: 1024 ** 2,
    G: 1024 ** 3,
    GB: 1000 ** 3,
    GIB: 1024 ** 3,
    T: 1024 ** 4,
    TB: 1000 ** 4,
    TIB: 1024 ** 4,
  };
  return Math.round(num * (mult[unit] ?? 1));
}

function parsePermFlags(flags: string): {
  read: boolean;
  write: boolean;
  owner: boolean;
} {
  const upper = flags.toUpperCase();
  return {
    read: upper.includes('R'),
    write: upper.includes('W'),
    owner: upper.includes('O'),
  };
}

export function parseBucketList(
  raw: string,
): Array<{ id: string; globalAliases: string[]; localAliases: string[] }> {
  const buckets: Array<{
    id: string;
    globalAliases: string[];
    localAliases: string[];
  }> = [];

  let hasCreatedColumn = false;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('===')) continue;
    if (/^ID\s+/i.test(line)) {
      if (/\bCreated\b/i.test(line)) {
        hasCreatedColumn = true;
      }
      continue;
    }

    const cols = line.split(/\s{2,}/).map((c) => c.trim());
    const id = cols[0] ?? '';
    if (!/^[a-f0-9]{16,64}$/i.test(id)) continue;

    const secondIsDate = /^\d{4}-\d{2}-\d{2}/.test(cols[1] ?? '');
    const aliasOffset = hasCreatedColumn || secondIsDate ? 2 : 1;

    const globalAliases = (cols[aliasOffset] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(
        (s) =>
          Boolean(s) &&
          s !== '-' &&
          !s.includes(':') &&
          !/^\d{4}-\d{2}-\d{2}/.test(s),
      );
    const localAliases = (cols[aliasOffset + 1] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && s !== '-');

    buckets.push({ id, globalAliases, localAliases });
  }

  return buckets;
}

export function parseBucketInfo(raw: string): GarageBucketInfo {
  let id = '';
  let objects = 0;
  let bytes = 0;
  let unfinishedUploads = 0;
  const globalAliases: string[] = [];
  const localAliases: string[] = [];
  const keys: GarageBucketKeyPermission[] = [];

  let section: 'header' | 'globalAliases' | 'keys' = 'header';

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z?\s+(INFO|WARN|DEBUG|TRACE)\b/i.test(line)) {
      continue;
    }

    if (/^Global aliases:/i.test(line)) {
      const inline = line.slice('Global aliases:'.length).trim();
      if (inline && inline !== '-' && inline.toLowerCase() !== 'none') {
        for (const a of inline.split(',').map((s) => s.trim()).filter(Boolean)) {
          if (!globalAliases.includes(a)) globalAliases.push(a);
        }
      }
      section = 'globalAliases';
      continue;
    }

    if (
      /^Key permissions:/i.test(line) ||
      /^====\s*KEYS/i.test(line) ||
      /^====\s*BUCKET\s+KEYS/i.test(line)
    ) {
      section = 'keys';
      continue;
    }

    if (line.startsWith('====')) {
      section = 'header';
      continue;
    }

    if (section === 'globalAliases') {
      if (line.includes(':')) {
        section = 'header';
        // Fall through to parse this line as header field
      } else {
        const alias = line.replace(/^[-*]\s*/, '').trim();
        if (alias && alias !== '-' && !globalAliases.includes(alias)) {
          globalAliases.push(alias);
        }
        continue;
      }
    }

    if (section === 'header') {
      const bucketMatch = line.match(/^Bucket(?:\s+ID)?:\s*([a-f0-9]{16,64})/i);
      if (bucketMatch?.[1]) {
        id = bucketMatch[1];
        continue;
      }
      const sizeMatch = line.match(/^Size:\s*(.+)$/i);
      if (sizeMatch?.[1]) {
        bytes = parseHumanSizeToBytes(sizeMatch[1]);
        continue;
      }
      const objMatch = line.match(/^Objects:\s*(\d+)/i);
      if (objMatch?.[1]) {
        objects = Number.parseInt(objMatch[1], 10);
        continue;
      }
      const unfMatch = line.match(/^Unfinished.*uploads:\s*(\d+)/i);
      if (unfMatch?.[1]) {
        unfinishedUploads = Number.parseInt(unfMatch[1], 10);
        continue;
      }
    } else if (section === 'keys') {
      if (/^Permissions\s+/i.test(line)) continue;
      const cols = line.split(/\s+/);
      if (cols.length >= 2 && /^GK[a-f0-9]+$/i.test(cols[1] ?? '')) {
        const perms = parsePermFlags(cols[0] ?? '');
        const keyId = cols[1]!;
        const rawName = (cols[2] ?? keyId).replace(/^\(+|\)+$/g, '').trim();
        const keyName = rawName || keyId;
        keys.push({
          keyId,
          keyName,
          ...perms,
        });
      }
    }
  }

  return {
    id,
    globalAliases,
    localAliases,
    objects,
    bytes,
    unfinishedUploads,
    keys,
  };
}

export function parseKeyList(
  raw: string,
): Array<{ id: string; name: string; created?: string; expiration?: string | null }> {
  const keys: Array<{
    id: string;
    name: string;
    created?: string;
    expiration?: string | null;
  }> = [];

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^ID\s+/i.test(line) || line.startsWith('===')) continue;
    const cols = line.split(/\s{2,}/).map((c) => c.trim());
    const id = cols[0] ?? '';
    if (!/^GK[a-f0-9]+$/i.test(id)) continue;

    // Columns can be: ID | Created | Name | Expiration  OR  ID | Name | Expiration
    if (cols.length >= 4) {
      keys.push({
        id,
        created: cols[1],
        name: cols[2] || id,
        expiration: cols[3] === 'never' ? null : (cols[3] ?? null),
      });
    } else if (cols.length === 3) {
      const secondLooksLikeDate = /^\d{4}-\d{2}-\d{2}/.test(cols[1] ?? '');
      keys.push({
        id,
        ...(secondLooksLikeDate ? { created: cols[1] } : {}),
        name: secondLooksLikeDate ? (cols[2] || id) : (cols[1] || id),
        expiration: secondLooksLikeDate
          ? null
          : cols[2] === 'never'
            ? null
            : (cols[2] ?? null),
      });
    } else {
      keys.push({ id, name: cols[1] || id });
    }
  }

  return keys;
}

export function parseKeyInfo(raw: string): GarageKeyInfo {
  let id = '';
  let name = '';
  let secretKey: string | undefined;
  let created: string | undefined;
  let expiration: string | null | undefined;
  let expired = false;
  let canCreateBuckets = false;
  const buckets: GarageKeyBucketPermission[] = [];

  let inBuckets = false;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (
      /BUCKET\s+PERMISSIONS|BUCKETS\s+FOR\s+THIS\s+KEY|^====\s*BUCKETS/i.test(
        line,
      )
    ) {
      inBuckets = true;
      continue;
    }
    if (line.startsWith('====')) continue;

    if (!inBuckets) {
      const nameMatch = line.match(/^Key name:\s*(.+)$/i);
      if (nameMatch?.[1]) {
        name = nameMatch[1].trim();
        continue;
      }
      const idMatch = line.match(/^Key ID:\s*(GK[a-f0-9]+)/i);
      if (idMatch?.[1]) {
        id = idMatch[1].trim();
        continue;
      }
      const secretMatch = line.match(/^Secret key:\s*(\S+)/i);
      if (secretMatch?.[1]) {
        secretKey = secretMatch[1].trim();
        continue;
      }
      const createdMatch = line.match(/^Created:\s*(.+)$/i);
      if (createdMatch?.[1]) {
        created = createdMatch[1].trim();
        continue;
      }
      const expMatch = line.match(/^Expiration:\s*(.+)$/i);
      if (expMatch?.[1]) {
        const val = expMatch[1].trim();
        expiration = val.toLowerCase() === 'never' ? null : val;
        continue;
      }
      const validMatch = line.match(/^Validity:\s*(.+)$/i);
      if (validMatch?.[1]) {
        expired = /expired/i.test(validMatch[1]);
        continue;
      }
      const createMatch = line.match(/^Can create buckets:\s*(true|false)/i);
      if (createMatch?.[1]) {
        canCreateBuckets = createMatch[1].toLowerCase() === 'true';
        continue;
      }
    } else {
      if (/^Permissions\s+/i.test(line)) continue;
      const cols = line.split(/\s+/);
      if (cols.length >= 2 && /^[a-f0-9]{16,64}$/i.test(cols[1] ?? '')) {
        const perms = parsePermFlags(cols[0] ?? '');
        const bucketId = cols[1]!;
        const aliases = cols
          .slice(2)
          .join(' ')
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter((s) => Boolean(s) && s !== '-');
        buckets.push({
          bucketId,
          bucketAliases: aliases,
          ...perms,
        });
      }
    }
  }

  return {
    id,
    name: name || id,
    ...(secretKey ? { secretKey } : {}),
    ...(created ? { created } : {}),
    ...(expiration !== undefined ? { expiration } : {}),
    expired,
    canCreateBuckets,
    buckets,
  };
}

export async function listBuckets(
  cluster: GarageClusterInfo,
): Promise<GarageBucketInfo[]> {
  const pod = getActivePodName(cluster);
  const rawList = await execGarage(cluster.namespace, pod, ['bucket', 'list']);
  const summaries = parseBucketList(rawList);

  const detailed = await Promise.all(
    summaries.map(async (entry) => {
      const lookupTarget = entry.globalAliases[0] ?? entry.id;
      try {
        const infoRaw = await execGarage(cluster.namespace, pod, [
          'bucket',
          'info',
          lookupTarget,
        ]).catch(() =>
          lookupTarget !== entry.id
            ? execGarage(cluster.namespace, pod, ['bucket', 'info', entry.id])
            : Promise.reject(new Error('bucket info failed')),
        );
        const parsed = parseBucketInfo(infoRaw);
        return {
          ...parsed,
          id: parsed.id || entry.id,
          globalAliases:
            parsed.globalAliases.length > 0
              ? parsed.globalAliases
              : entry.globalAliases,
          localAliases:
            parsed.localAliases.length > 0
              ? parsed.localAliases
              : entry.localAliases,
        };
      } catch {
        return {
          id: entry.id,
          globalAliases: entry.globalAliases,
          localAliases: entry.localAliases,
          objects: 0,
          bytes: 0,
          unfinishedUploads: 0,
          keys: [],
        };
      }
    }),
  );

  detailed.sort((a, b) =>
    (a.globalAliases[0] ?? a.id).localeCompare(b.globalAliases[0] ?? b.id),
  );
  return detailed;
}

export async function createBucket(
  cluster: GarageClusterInfo,
  bucketName: string,
): Promise<void> {
  const check = validateBucketName(bucketName);
  if (!check.valid) {
    throw new Error(check.error ?? 'Nombre de bucket inválido.');
  }
  const pod = getActivePodName(cluster);
  await execGarage(cluster.namespace, pod, [
    'bucket',
    'create',
    bucketName.trim(),
  ]);
}

export async function deleteBucket(
  cluster: GarageClusterInfo,
  bucketNameOrId: string,
): Promise<void> {
  const pod = getActivePodName(cluster);
  await execGarage(cluster.namespace, pod, [
    'bucket',
    'delete',
    bucketNameOrId.trim(),
    '--yes',
  ]);
}

/**
 * Empties all objects and unfinished multipart uploads inside a bucket via S3
 * (using a short-lived temporary Garage key + kubectl port-forward) and then
 * deletes the bucket itself.
 */
export async function forceDeleteBucket(
  cluster: GarageClusterInfo,
  bucket: GarageBucketInfo,
  onStatus?: (message: string) => void,
): Promise<{ deletedObjects: number; abortedUploads: number }> {
  const bucketAlias = bucket.globalAliases[0];
  if (!bucketAlias) {
    throw new Error(
      'El bucket no tiene alias global para vaciarlo por S3. Asígnale un alias o vacíalo antes de eliminarlo.',
    );
  }

  onStatus?.(`Creando clave temporal para vaciar "${bucketAlias}"...`);
  const tempKey = await createKey(cluster, `k3g-purge-${Date.now()}`);
  if (!tempKey.secretKey) {
    await deleteKey(cluster, tempKey.id).catch(() => {});
    throw new Error(
      'No se pudo obtener el secreto de la clave temporal para vaciar el bucket.',
    );
  }

  let deletedObjects = 0;
  let abortedUploads = 0;

  try {
    await updateBucketKeyPermissions(cluster, {
      bucketNameOrId: bucketAlias,
      keyId: tempKey.id,
      read: true,
      write: true,
      owner: true,
    });

    await withClusterS3Endpoint(cluster, async (endpoint) => {
      const creds = {
        endpoint,
        region: cluster.s3Region,
        accessKeyId: tempKey.id,
        secretAccessKey: tempKey.secretKey!,
      };

      onStatus?.(`Listando archivos dentro de "${bucketAlias}"...`);
      const objects = await listS3Objects(creds, bucketAlias);
      for (let i = 0; i < objects.length; i += 1) {
        const obj = objects[i]!;
        onStatus?.(
          `Eliminando archivos de "${bucketAlias}" (${i + 1}/${objects.length})...`,
        );
        await deleteS3Object(creds, bucketAlias, obj.key);
        deletedObjects += 1;
      }

      const uploads = await listS3MultipartUploads(creds, bucketAlias);
      for (let i = 0; i < uploads.length; i += 1) {
        const up = uploads[i]!;
        onStatus?.(
          `Abortando subidas incompletas (${i + 1}/${uploads.length})...`,
        );
        await abortS3MultipartUpload(creds, bucketAlias, up.key, up.uploadId);
        abortedUploads += 1;
      }
    });
  } finally {
    await deleteKey(cluster, tempKey.id).catch(() => {});
  }

  onStatus?.(`Eliminando bucket "${bucketAlias}" en Garage...`);
  await deleteBucket(cluster, bucketAlias);

  return { deletedObjects, abortedUploads };
}

export async function listKeys(
  cluster: GarageClusterInfo,
  options: { includeSecrets?: boolean } = {},
): Promise<GarageKeyInfo[]> {
  const pod = getActivePodName(cluster);
  const rawList = await execGarage(cluster.namespace, pod, ['key', 'list']);
  const summaries = parseKeyList(rawList);

  const detailed = await Promise.all(
    summaries.map(async (entry) => {
      try {
        const args = options.includeSecrets
          ? ['key', 'info', '--show-secret', entry.id]
          : ['key', 'info', entry.id];
        const infoRaw = await execGarage(cluster.namespace, pod, args);
        const parsed = parseKeyInfo(infoRaw);
        return {
          ...parsed,
          id: parsed.id || entry.id,
          name: parsed.name || entry.name,
        };
      } catch {
        return {
          id: entry.id,
          name: entry.name,
          ...(entry.created ? { created: entry.created } : {}),
          ...(entry.expiration !== undefined
            ? { expiration: entry.expiration }
            : {}),
          buckets: [],
        };
      }
    }),
  );

  detailed.sort((a, b) => a.name.localeCompare(b.name));
  return detailed;
}

export async function createKey(
  cluster: GarageClusterInfo,
  keyName: string,
): Promise<GarageKeyInfo> {
  const check = validateKeyName(keyName);
  if (!check.valid) {
    throw new Error(check.error ?? 'Nombre de clave inválido.');
  }
  const pod = getActivePodName(cluster);
  const raw = await execGarage(cluster.namespace, pod, [
    'key',
    'create',
    keyName.trim(),
  ]);
  const parsed = parseKeyInfo(raw);
  if (!parsed.id) {
    throw new Error(`No se pudo crear la clave "${keyName}". Salida: ${raw}`);
  }
  return parsed;
}

export async function importKey(
  namespace: string,
  podName: string,
  params: { keyId: string; secretKey: string; name: string },
): Promise<void> {
  await execGarage(
    namespace,
    podName,
    [
      'key',
      'import',
      params.keyId,
      params.secretKey,
      '-n',
      params.name,
      '--yes',
    ],
    { redact: [params.secretKey] },
  );
}

export async function deleteKey(
  cluster: GarageClusterInfo,
  keyId: string,
): Promise<void> {
  const pod = getActivePodName(cluster);
  await execGarage(cluster.namespace, pod, [
    'key',
    'delete',
    keyId.trim(),
    '--yes',
  ]);
}

export async function updateBucketKeyPermissions(
  cluster: GarageClusterInfo,
  params: {
    bucketNameOrId: string;
    keyId: string;
    read: boolean;
    write: boolean;
    owner: boolean;
  },
): Promise<void> {
  const pod = getActivePodName(cluster);
  const allowFlags: string[] = [];
  const denyFlags: string[] = [];

  if (params.read) allowFlags.push('--read');
  else denyFlags.push('--read');

  if (params.write) allowFlags.push('--write');
  else denyFlags.push('--write');

  if (params.owner) allowFlags.push('--owner');
  else denyFlags.push('--owner');

  if (allowFlags.length > 0) {
    await execGarage(cluster.namespace, pod, [
      'bucket',
      'allow',
      ...allowFlags,
      params.bucketNameOrId,
      '--key',
      params.keyId,
    ]);
  }
  if (denyFlags.length > 0) {
    await execGarage(cluster.namespace, pod, [
      'bucket',
      'deny',
      ...denyFlags,
      params.bucketNameOrId,
      '--key',
      params.keyId,
    ]);
  }
}

interface K8sServiceFull {
  apiVersion?: string;
  kind?: string;
  metadata?: Record<string, unknown>;
  spec?: {
    type?: string;
    ports?: Array<{
      name?: string;
      port?: number;
      targetPort?: number;
      protocol?: string;
      nodePort?: number;
    }>;
    [key: string]: unknown;
  };
}

export async function setClusterExposureType(
  cluster: GarageClusterInfo,
  exposureType: GarageExposureType,
): Promise<{ exposureType: GarageExposureType; nodePort: number | null }> {
  if (exposureType === 'Closed') {
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'delete',
        'service',
        cluster.s3ServiceName,
        '--ignore-not-found=true',
      ],
      { timeoutMs: 15_000 },
    );
    return { exposureType: 'Closed', nodePort: null };
  }

  // Check whether S3 Service currently exists (it won't if transitioning from Closed)
  let existingSvc: K8sServiceFull | null = null;
  try {
    existingSvc = await runKubectlJson<K8sServiceFull>(
      ['-n', cluster.namespace, 'get', 'service', cluster.s3ServiceName, '-o', 'json'],
      { timeoutMs: 10_000 },
    );
  } catch {
    existingSvc = null;
  }

  if (!existingSvc) {
    const manifest = buildS3ServiceManifest({
      clusterName: cluster.name,
      namespace: cluster.namespace,
      labelId: cluster.labelId,
      replicationFactor: cluster.replicationFactor,
      agents: cluster.labeledAgents,
      dataSize: cluster.dataSize,
      metaSize: cluster.metaSize,
      s3Region: cluster.s3Region,
      exposureType,
      paused: cluster.paused,
    });
    await runKubectl(['apply', '-f', '-'], {
      stdin: serializeManifestStream([manifest]),
      timeoutMs: 15_000,
    });
  } else if (exposureType === 'NodePort') {
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'patch',
        'service',
        cluster.s3ServiceName,
        '--type=merge',
        '-p',
        JSON.stringify({ spec: { type: 'NodePort' } }),
      ],
      { timeoutMs: 15_000 },
    );
  } else {
    const ports = (existingSvc.spec?.ports ?? []).map((p) => {
      const copy = { ...p };
      delete copy.nodePort;
      return copy;
    });
    const updated: K8sServiceFull = {
      ...existingSvc,
      spec: {
        ...existingSvc.spec,
        type: 'ClusterIP',
        ports,
      },
    };
    await runKubectl(['replace', '-f', '-'], {
      stdin: JSON.stringify(updated),
      timeoutMs: 15_000,
    });
  }

  const refreshed = await runKubectlJson<K8sServiceFull>(
    ['-n', cluster.namespace, 'get', 'service', cluster.s3ServiceName, '-o', 'json'],
    { timeoutMs: 12_000 },
  );
  const s3Port = refreshed.spec?.ports?.find(
    (p) => p.name === 's3-api' || p.port === DEFAULT_S3_PORT,
  );
  return {
    exposureType:
      refreshed.spec?.type === 'NodePort' ? 'NodePort' : 'ClusterIP',
    nodePort: s3Port?.nodePort ?? null,
  };
}

export function formatClusterEnvContent(params: {
  cluster: GarageClusterInfo;
  key?: GarageKeyInfo | null;
  bucketName?: string | null;
}): string {
  const modeLabel =
    params.cluster.exposureType === 'Closed'
      ? 'Closed (Sin acceso fijo)'
      : params.cluster.exposureType === 'NodePort'
        ? 'NodePort (Local)'
        : 'ClusterIP (Privado)';
  const lines = [
    `# Garage S3 — ${params.cluster.name} (namespace: ${params.cluster.namespace}, modo: ${modeLabel})`,
    ...(params.cluster.internalEndpointUrl
      ? [`# URL DNS interna: ${params.cluster.internalEndpointUrl}`]
      : []),
    ...(params.cluster.nodeEndpointUrl
      ? [`# URL IP nodo: ${params.cluster.nodeEndpointUrl}`]
      : []),
    `S3_ENDPOINT=${params.cluster.endpointUrl}`,
    `S3_REGION=${params.cluster.s3Region}`,
    `S3_ACCESS_KEY_ID=${params.key?.id ?? ''}`,
    `S3_SECRET_ACCESS_KEY=${params.key?.secretKey ?? ''}`,
    `S3_BUCKET=${params.bucketName ?? ''}`,
    'S3_FORCE_PATH_STYLE=true',
    '',
  ];
  return lines.join('\n');
}

export async function exportClusterEnvFile(params: {
  cluster: GarageClusterInfo;
  key?: GarageKeyInfo | null;
  bucketName?: string | null;
  targetDir?: string;
  fileName?: string;
}): Promise<{ filePath: string; content: string }> {
  const dir = params.targetDir ?? process.cwd();
  const fileName = params.fileName ?? '.env';
  const filePath = path.join(dir, fileName);
  const content = formatClusterEnvContent(params);
  await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
  return { filePath, content };
}
