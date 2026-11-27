import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  GarageClusterInfo,
  ProgressCallback,
  ProgressStep,
} from '../types/k8s.js';
import { formatBytes } from '../utils/validation.js';
import {
  createKey,
  deleteKey,
  listBuckets,
  listKeys,
  updateBucketKeyPermissions,
} from './access.js';
import {
  getS3Object,
  listS3Objects,
  withClusterS3Endpoint,
} from './s3Client.js';

export interface BackupProviderDescriptor {
  id: 'local';
  label: string;
  description: string;
}

/**
 * Extensible registry of backup targets. Additional providers (e.g. remote S3,
 * Restic, SSH/rsync) can be registered here in the future.
 */
export const BACKUP_PROVIDERS: readonly BackupProviderDescriptor[] = [
  {
    id: 'local',
    label: 'Máquina local (esta estación con kubectl)',
    description:
      'Descarga manifest.json (buckets/permisos) y todos los objetos S3 en ./backups/',
  },
] as const;

export interface LocalBackupResult {
  backupDir: string;
  manifestPath: string;
  bucketCount: number;
  objectCount: number;
  totalBytes: number;
}

function formatTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/**
 * Resolves an S3 object key safely inside a local target directory, preventing
 * path traversal outside the backup root.
 */
export function resolveSafeBackupObjectPath(
  bucketRootDir: string,
  objectKey: string,
): string {
  const cleanedSegments = objectKey
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..');

  const resolvedRoot = path.resolve(bucketRootDir);
  const fullPath = path.resolve(
    resolvedRoot,
    ...(cleanedSegments.length > 0 ? cleanedSegments : ['_unnamed']),
  );

  if (
    fullPath !== resolvedRoot &&
    !fullPath.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`Ruta de objeto inválida detectada en backup: "${objectKey}"`);
  }
  return fullPath;
}

function makeProgressTracker(
  labels: string[],
  onProgress?: ProgressCallback,
) {
  const steps: ProgressStep[] = labels.map((label) => ({
    label,
    status: 'pending',
  }));

  const emit = (message: string) => {
    const completed = steps.filter(
      (s) => s.status === 'ok' || s.status === 'warn',
    ).length;
    const running = steps.some((s) => s.status === 'running') ? 0.4 : 0;
    const percent = Math.min(
      100,
      Math.round(((completed + running) / Math.max(1, steps.length)) * 100),
    );
    onProgress?.({
      steps: steps.map((s) => ({ ...s })),
      percent,
      message,
    });
  };

  const set = (
    idx: number,
    status: ProgressStep['status'],
    detail?: string,
  ) => {
    const step = steps[idx];
    if (step) {
      step.status = status;
      if (detail !== undefined) step.detail = detail;
    }
    emit(detail ?? step?.label ?? '');
  };

  return { steps, set, emit };
}

export async function runLocalBackup(
  cluster: GarageClusterInfo,
  options: { baseDir?: string } = {},
  onProgress?: ProgressCallback,
): Promise<LocalBackupResult> {
  if (cluster.paused) {
    throw new Error(
      `El clúster "${cluster.name}" está pausado. Reanúdalo primero para hacer un backup.`,
    );
  }

  const baseDir = options.baseDir ?? path.join(process.cwd(), 'backups');
  const backupDir = path.join(
    baseDir,
    `${cluster.name}-${formatTimestamp(new Date())}`,
  );
  const manifestPath = path.join(backupDir, 'manifest.json');

  const tracker = makeProgressTracker(
    [
      'Preparar carpeta local y leer metadatos (buckets y keys)',
      'Guardar manifest.json del clúster',
      'Descargar objetos de todos los buckets por S3',
      'Limpiar clave temporal y finalizar',
    ],
    onProgress,
  );

  // 1. Prepare directory & read metadata
  tracker.set(0, 'running', `Creando ${backupDir} y consultando Garage...`);
  await mkdir(backupDir, { recursive: true });
  const [buckets, keys] = await Promise.all([
    listBuckets(cluster),
    listKeys(cluster, { includeSecrets: true }),
  ]);
  const bucketNames = buckets
    .map((b) => b.globalAliases[0])
    .filter((name): name is string => Boolean(name));
  tracker.set(
    0,
    'ok',
    `${bucketNames.length} bucket(s) y ${keys.length} key(s) encontrados`,
  );

  // 2. Write manifest.json
  tracker.set(1, 'running', 'Escribiendo manifest.json...');
  const manifest = {
    tool: 'k3g',
    createdAt: new Date().toISOString(),
    cluster: {
      name: cluster.name,
      namespace: cluster.namespace,
      labelId: cluster.labelId,
      replicationFactor: cluster.replicationFactor,
      s3Region: cluster.s3Region,
      dataSize: cluster.dataSize,
      metaSize: cluster.metaSize,
      exposureType: cluster.exposureType,
    },
    buckets,
    keys: keys.map((k) => ({
      id: k.id,
      name: k.name,
      secretKey: k.secretKey ?? null,
      buckets: k.buckets,
    })),
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  tracker.set(1, 'ok', 'manifest.json guardado');

  // 3. Download all S3 objects via temporary read-only key + port-forward
  let objectCount = 0;
  let totalBytes = 0;

  if (bucketNames.length === 0) {
    tracker.set(2, 'ok', 'Sin buckets con objetos para descargar');
    tracker.set(3, 'ok', `Backup listo en ${backupDir}`);
    return {
      backupDir,
      manifestPath,
      bucketCount: 0,
      objectCount: 0,
      totalBytes: 0,
    };
  }

  tracker.set(2, 'running', 'Abriendo túnel S3 y descargando objetos...');
  const tempKey = await createKey(cluster, `k3g-backup-${Date.now()}`);
  try {
    for (const bName of bucketNames) {
      await updateBucketKeyPermissions(cluster, {
        bucketNameOrId: bName,
        keyId: tempKey.id,
        read: true,
        write: false,
        owner: false,
      });
    }

    await withClusterS3Endpoint(cluster, async (endpoint) => {
      const creds = {
        endpoint,
        region: cluster.s3Region,
        accessKeyId: tempKey.id,
        secretAccessKey: tempKey.secretKey ?? '',
      };

      for (const bName of bucketNames) {
        const bucketDir = path.join(backupDir, 'buckets', bName);
        await mkdir(bucketDir, { recursive: true });

        const objects = await listS3Objects(creds, bName);
        for (const obj of objects) {
          if (obj.key.endsWith('/') && obj.size === 0) {
            continue;
          }
          const downloaded = await getS3Object(creds, bName, obj.key);
          const outFile = resolveSafeBackupObjectPath(bucketDir, obj.key);
          await mkdir(path.dirname(outFile), { recursive: true });
          await writeFile(outFile, downloaded.data);
          objectCount += 1;
          totalBytes += downloaded.data.length;
          tracker.emit(
            `Descargando ${bName}/${obj.key} (${objectCount} archivos · ${formatBytes(totalBytes)})`,
          );
        }
      }
    });

    tracker.set(
      2,
      'ok',
      `${objectCount} objeto(s) descargados (${formatBytes(totalBytes)})`,
    );
  } finally {
    tracker.set(3, 'running', 'Eliminando clave temporal de lectura...');
    await deleteKey(cluster, tempKey.id).catch(() => {});
  }

  tracker.set(3, 'ok', `Backup guardado en ${backupDir}`);
  return {
    backupDir,
    manifestPath,
    bucketCount: bucketNames.length,
    objectCount,
    totalBytes,
  };
}
