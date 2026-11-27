import type {
  GarageClusterInfo,
  GaragePodMember,
  ProgressCallback,
  ProgressStep,
} from '../types/k8s.js';
import {
  AGENTS_ANNOTATION,
  buildMemberZoneName,
  buildNodeLabelKey,
  DEFAULT_ADMIN_PORT,
  DEFAULT_GARAGE_IMAGE,
  DEFAULT_RPC_PORT,
  DEFAULT_S3_PORT,
  DEFAULT_STORAGE_CLASS,
  generateClusterId,
  K3G_CLUSTER_ID_LABEL_KEY,
  K3G_CLUSTER_LABEL_KEY,
  K3G_DATA_SIZE_ANNOTATION,
  K3G_ID_ANNOTATION,
  K3G_MANAGED_LABEL_KEY,
  K3G_MEMBER_INDEX_ANNOTATION,
  K3G_MEMBER_LABEL_KEY,
  K3G_META_SIZE_ANNOTATION,
  K3G_RF_ANNOTATION,
  K3G_TARGET_AGENT_ANNOTATION,
  K3G_ZONE_ANNOTATION,
  toGarageCapacity,
  validateStorageSize,
} from '../utils/validation.js';
import {
  createBucket,
  createKey,
  deleteKey,
  getActivePodName,
  importKey,
  listBuckets,
  listKeys,
  updateBucketKeyPermissions,
} from './access.js';
import {
  listGarageClusters,
  waitForMemberPodReady,
} from './clusters.js';
import {
  applyGarageLayout,
  assignGarageLayout,
  connectGarageNode,
  execGarage,
  getGarageLayoutVersion,
  getGarageNodeId,
  getGaragePendingSyncItems,
  getGarageStatus,
  removeGarageLayoutNode,
} from './garageCli.js';
import { runKubectl } from './kubectl.js';
import {
  buildGarageToml,
  buildMemberStatefulSetManifest,
  generateHexSecret,
  serializeManifestStream,
} from './manifests.js';
import {
  labelNamespaceForCluster,
  labelNodeForCluster,
  listNodes,
  unlabelNamespaceForCluster,
  unlabelNodeForCluster,
} from './nodes.js';
import {
  getS3Object,
  listS3Objects,
  putS3Object,
  withClusterS3Endpoint,
  withS3PortForward,
} from './s3Client.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

export async function waitForGarageSyncComplete(params: {
  namespace: string;
  podName: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<void> {
  const timeoutMs = params.timeoutMs ?? 180_000;
  const pollIntervalMs = params.pollIntervalMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  let consecutiveZero = 0;

  while (Date.now() < deadline) {
    const { pending } = await getGaragePendingSyncItems(
      params.namespace,
      params.podName,
    );
    if (pending === 0) {
      consecutiveZero += 1;
      if (consecutiveZero >= 2) {
        return;
      }
    } else {
      consecutiveZero = 0;
    }
    await sleep(pollIntervalMs);
  }

  throw new Error(
    `Tiempo agotado esperando la sincronización de datos en "${params.podName}".`,
  );
}

/**
 * Moves a single Garage member pod (for 1-replica clusters OR pod-by-pod in >1-replica clusters)
 * to another k3s agent following Part 1 (Method A) of garage-migraciones.md:
 * same cluster, same rpc_secret, add node -> layout assign+remove+apply -> wait sync -> cleanup old pod/PVC/label.
 */
export async function moveMemberToAgent(
  cluster: GarageClusterInfo,
  member: GaragePodMember,
  targetAgent: string,
  onProgress?: ProgressCallback,
): Promise<{ newStatefulSetName: string; newPodName: string }> {
  if (cluster.paused) {
    throw new Error(
      'El clúster está pausado. Reanúdalo antes de trasladar un pod de agente.',
    );
  }
  const sourceAgent = member.scheduledNode ?? member.targetAgent;
  if (sourceAgent === targetAgent) {
    throw new Error(
      `El pod "${member.podName}" ya se encuentra en el agente "${targetAgent}".`,
    );
  }

  const maxIndex = cluster.members.reduce(
    (max, m) => Math.max(max, m.memberIndex),
    0,
  );
  const newMemberIndex = maxIndex + 1;
  const newStsName = `garage-${cluster.name}-${newMemberIndex}`;

  const tracker = makeProgressTracker(
    [
      `Etiquetar agente destino (${targetAgent})`,
      `Desplegar nuevo pod miembro (${newStsName}) en ${targetAgent}`,
      'Esperar arranque Ready del nuevo pod',
      'Conectar nuevo nodo y actualizar layout de Garage',
      'Esperar sincronización de datos sin tareas pendientes',
      'Limpiar pod viejo, PVCs antiguos y labels residuales',
    ],
    onProgress,
  );

  const targetAlreadyLabeled = cluster.labeledAgents.includes(targetAgent);
  let newStsApplied = false;
  let layoutApplied = false;

  try {
    // 1. Label target agent with same cluster idLabel
    tracker.set(0, 'running', `Aplicando tsure.io/k3g-${cluster.labelId}=true en ${targetAgent}...`);
    await labelNodeForCluster(targetAgent, cluster.labelId);
    tracker.set(0, 'ok', `Agente "${targetAgent}" etiquetado`);

    // 2. Deploy new member StatefulSet pinned to targetAgent with same zone & secret
    tracker.set(1, 'running', `Creando StatefulSet ${newStsName}...`);
    const newStsManifest = buildMemberStatefulSetManifest({
      clusterName: cluster.name,
      namespace: cluster.namespace,
      labelId: cluster.labelId,
      memberIndex: newMemberIndex,
      targetAgent,
      zone: member.zone,
      dataSize: cluster.dataSize,
      metaSize: cluster.metaSize,
      image: cluster.image || DEFAULT_GARAGE_IMAGE,
    });
    // Preserve ConfigMap/Secret/Headless references from existing cluster
    await runKubectl(['apply', '-f', '-'], {
      stdin: serializeManifestStream([newStsManifest]),
      timeoutMs: 25_000,
    });
    newStsApplied = true;
    tracker.set(1, 'ok', `StatefulSet "${newStsName}" aplicado (zona: ${member.zone})`);

    // 3. Wait for new pod Ready
    tracker.set(2, 'running', `Esperando pod Ready para ${newStsName}...`);
    const newPod = await waitForMemberPodReady({
      namespace: cluster.namespace,
      stsName: newStsName,
    });
    tracker.set(2, 'ok', `Pod ${newPod.podName} Ready en ${newPod.nodeName} (${newPod.podIp})`);

    // 4. Connect new node & update Garage layout
    tracker.set(3, 'running', 'Conectando nodo nuevo y aplicando layout...');
    const oldNodeId = await getGarageNodeId(cluster.namespace, member.podName);
    const newNodeId = await getGarageNodeId(cluster.namespace, newPod.podName);

    await connectGarageNode(
      cluster.namespace,
      member.podName,
      newNodeId,
      newPod.podIp,
    );

    const currentVersion = await getGarageLayoutVersion(
      cluster.namespace,
      member.podName,
    );
    const capacity = toGarageCapacity(cluster.dataSize);

    await assignGarageLayout(cluster.namespace, member.podName, {
      nodeId: newNodeId,
      zone: member.zone,
      capacity,
    });
    await removeGarageLayoutNode(cluster.namespace, member.podName, oldNodeId);
    await applyGarageLayout(
      cluster.namespace,
      member.podName,
      currentVersion + 1,
    );
    layoutApplied = true;
    tracker.set(
      3,
      'ok',
      `Layout v${currentVersion + 1} aplicado (${newNodeId.slice(0, 12)} ← ${oldNodeId.slice(0, 12)})`,
    );

    // 5. Wait for sync
    tracker.set(4, 'running', 'Sincronizando bloques y metadata hacia el nuevo agente...');
    await waitForGarageSyncComplete({
      namespace: cluster.namespace,
      podName: newPod.podName,
    });
    await getGarageStatus(cluster.namespace, newPod.podName);
    tracker.set(4, 'ok', 'Sincronización completada (0 tareas pendientes)');

    // 6. Cleanup old StatefulSet, PVCs, and source node label if unused
    tracker.set(5, 'running', `Eliminando ${member.statefulSetName} y limpiando PVCs/labels...`);
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'delete',
        'statefulset',
        member.statefulSetName,
        '--ignore-not-found=true',
      ],
      { timeoutMs: 30_000 },
    );
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'delete',
        'pvc',
        '-l',
        `${K3G_MEMBER_LABEL_KEY}=${member.statefulSetName}`,
        '--ignore-not-found=true',
      ],
      { timeoutMs: 30_000 },
    );

    const remainingAgents = new Set<string>();
    for (const m of cluster.members) {
      if (m.statefulSetName === member.statefulSetName) continue;
      const a = m.scheduledNode ?? m.targetAgent;
      if (a && a !== '-') remainingAgents.add(a);
    }
    remainingAgents.add(targetAgent);

    if (sourceAgent && sourceAgent !== '-' && !remainingAgents.has(sourceAgent)) {
      await unlabelNodeForCluster(sourceAgent, cluster.labelId).catch(() => {});
    }

    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'annotate',
        'service',
        cluster.s3ServiceName,
        `${AGENTS_ANNOTATION}=${Array.from(remainingAgents).sort().join(',')}`,
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    ).catch(() => {});

    tracker.set(
      5,
      'ok',
      `Limpieza completada (${member.statefulSetName} eliminado, activo en ${targetAgent})`,
    );

    return {
      newStatefulSetName: newStsName,
      newPodName: newPod.podName,
    };
  } catch (err) {
    if (!layoutApplied) {
      if (newStsApplied) {
        await runKubectl(
          [
            '-n',
            cluster.namespace,
            'delete',
            'statefulset',
            newStsName,
            '--ignore-not-found=true',
          ],
          { timeoutMs: 25_000 },
        ).catch(() => {});
        await runKubectl(
          [
            '-n',
            cluster.namespace,
            'delete',
            'pvc',
            '-l',
            `${K3G_MEMBER_LABEL_KEY}=${newStsName}`,
            '--ignore-not-found=true',
          ],
          { timeoutMs: 25_000 },
        ).catch(() => {});
      }
      if (!targetAlreadyLabeled) {
        await unlabelNodeForCluster(targetAgent, cluster.labelId).catch(() => {});
      }
    }
    throw err;
  }
}

function buildMigrationGenerationManifests(params: {
  cluster: GarageClusterInfo;
  newLabelId: string;
  targetReplicas: number;
  targetAgents: string[];
  rpcSecret: string;
  adminToken: string;
}): {
  tempS3ServiceName: string;
  headlessName: string;
  configMapName: string;
  secretName: string;
  stsNames: string[];
  manifests: Record<string, unknown>[];
} {
  const prefix = `garage-${params.cluster.name}-g${params.newLabelId}`;
  const secretName = `${prefix}-rpc`;
  const configMapName = `${prefix}-config`;
  const headlessName = `${prefix}-headless`;
  const tempS3ServiceName = `${prefix}-s3`;
  const nodeLabelKey = buildNodeLabelKey(params.newLabelId);

  const genLabels: Record<string, string> = {
    [K3G_MANAGED_LABEL_KEY]: 'true',
    [K3G_CLUSTER_LABEL_KEY]: params.cluster.name,
    [K3G_CLUSTER_ID_LABEL_KEY]: params.newLabelId,
  };

  const manifests: Record<string, unknown>[] = [
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: secretName,
        namespace: params.cluster.namespace,
        labels: genLabels,
      },
      type: 'Opaque',
      stringData: {
        rpc_secret: params.rpcSecret,
        admin_token: params.adminToken,
      },
    },
    {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: configMapName,
        namespace: params.cluster.namespace,
        labels: genLabels,
        annotations: {
          [K3G_ID_ANNOTATION]: params.newLabelId,
          [K3G_RF_ANNOTATION]: String(params.targetReplicas),
          [K3G_DATA_SIZE_ANNOTATION]: params.cluster.dataSize,
          [K3G_META_SIZE_ANNOTATION]: params.cluster.metaSize,
          [AGENTS_ANNOTATION]: params.targetAgents.join(','),
        },
      },
      data: {
        'garage.toml': buildGarageToml({
          replicationFactor: params.targetReplicas,
          s3Region: params.cluster.s3Region,
        }),
      },
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: headlessName,
        namespace: params.cluster.namespace,
        labels: genLabels,
      },
      spec: {
        clusterIP: 'None',
        publishNotReadyAddresses: true,
        selector: genLabels,
        ports: [
          {
            name: 'rpc',
            port: DEFAULT_RPC_PORT,
            targetPort: DEFAULT_RPC_PORT,
            protocol: 'TCP',
          },
        ],
      },
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: {
        name: tempS3ServiceName,
        namespace: params.cluster.namespace,
        labels: {
          [K3G_CLUSTER_ID_LABEL_KEY]: params.newLabelId,
          'tsure.io/k3g-migration-temp': 'true',
        },
      },
      spec: {
        type: 'ClusterIP',
        selector: genLabels,
        ports: [
          {
            name: 's3-api',
            port: DEFAULT_S3_PORT,
            targetPort: DEFAULT_S3_PORT,
            protocol: 'TCP',
          },
          {
            name: 'admin',
            port: DEFAULT_ADMIN_PORT,
            targetPort: DEFAULT_ADMIN_PORT,
            protocol: 'TCP',
          },
        ],
      },
    },
  ];

  const stsNames: string[] = [];
  params.targetAgents.forEach((agent, index) => {
    const stsName = `${prefix}-${index}`;
    const zone = buildMemberZoneName(index);
    stsNames.push(stsName);

    const memberLabels: Record<string, string> = {
      ...genLabels,
      [K3G_MEMBER_LABEL_KEY]: stsName,
    };

    const makePvc = (name: string, size: string) => ({
      metadata: { name, labels: memberLabels },
      spec: {
        accessModes: ['ReadWriteOnce'],
        storageClassName: DEFAULT_STORAGE_CLASS,
        resources: { requests: { storage: size } },
      },
    });

    manifests.push({
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: {
        name: stsName,
        namespace: params.cluster.namespace,
        labels: memberLabels,
        annotations: {
          [K3G_ID_ANNOTATION]: params.newLabelId,
          [K3G_ZONE_ANNOTATION]: zone,
          [K3G_TARGET_AGENT_ANNOTATION]: agent,
          [K3G_MEMBER_INDEX_ANNOTATION]: String(index),
          [K3G_DATA_SIZE_ANNOTATION]: params.cluster.dataSize,
          [K3G_META_SIZE_ANNOTATION]: params.cluster.metaSize,
        },
      },
      spec: {
        serviceName: headlessName,
        replicas: 1,
        selector: { matchLabels: memberLabels },
        template: {
          metadata: {
            labels: memberLabels,
            annotations: {
              [K3G_ZONE_ANNOTATION]: zone,
              [K3G_TARGET_AGENT_ANNOTATION]: agent,
            },
          },
          spec: {
            affinity: {
              nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: {
                  nodeSelectorTerms: [
                    {
                      matchExpressions: [
                        { key: nodeLabelKey, operator: 'Exists' },
                        {
                          key: 'kubernetes.io/hostname',
                          operator: 'In',
                          values: [agent],
                        },
                      ],
                    },
                  ],
                },
              },
            },
            containers: [
              {
                name: 'garage',
                image: params.cluster.image || DEFAULT_GARAGE_IMAGE,
                args: ['/garage', '-c', '/etc/garage.toml', 'server'],
                env: [
                  {
                    name: 'POD_IP',
                    valueFrom: { fieldRef: { fieldPath: 'status.podIP' } },
                  },
                  {
                    name: 'GARAGE_RPC_PUBLIC_ADDR',
                    value: `$(POD_IP):${DEFAULT_RPC_PORT}`,
                  },
                ],
                ports: [
                  { name: 's3-api', containerPort: DEFAULT_S3_PORT },
                  { name: 'rpc', containerPort: DEFAULT_RPC_PORT },
                  { name: 'admin', containerPort: DEFAULT_ADMIN_PORT },
                ],
                readinessProbe: {
                  tcpSocket: { port: DEFAULT_RPC_PORT },
                  initialDelaySeconds: 2,
                  periodSeconds: 3,
                },
                livenessProbe: {
                  tcpSocket: { port: DEFAULT_RPC_PORT },
                  initialDelaySeconds: 10,
                  periodSeconds: 15,
                },
                resources: {
                  requests: { cpu: '50m', memory: '128Mi' },
                  limits: { cpu: '1000m', memory: '512Mi' },
                },
                volumeMounts: [
                  {
                    name: 'config',
                    mountPath: '/etc/garage.toml',
                    subPath: 'garage.toml',
                    readOnly: true,
                  },
                  {
                    name: 'rpc-secret',
                    mountPath: '/etc/garage-secret',
                    readOnly: true,
                  },
                  { name: 'meta', mountPath: '/var/lib/garage/meta' },
                  { name: 'data', mountPath: '/var/lib/garage/data' },
                ],
              },
            ],
            volumes: [
              { name: 'config', configMap: { name: configMapName } },
              {
                name: 'rpc-secret',
                secret: { secretName, defaultMode: 0o400 },
              },
            ],
          },
        },
        volumeClaimTemplates: [
          makePvc('meta', params.cluster.metaSize),
          makePvc('data', params.cluster.dataSize),
        ],
      },
    });
  });

  return {
    tempS3ServiceName,
    headlessName,
    configMapName,
    secretName,
    stsNames,
    manifests,
  };
}

/**
 * Changes the replication_factor / replica count of a Garage cluster following
 * Part 2 of garage-migraciones.md:
 * new cluster with new rpc_secret & distinct zones -> recreate buckets & import keys ->
 * S3 sync & verify all objects -> cutover stable S3 Service -> cleanup old cluster & labels.
 */
export async function changeReplicationFactor(
  cluster: GarageClusterInfo,
  targetReplicas: number,
  targetAgents: string[],
  onProgress?: ProgressCallback,
): Promise<{
  newLabelId: string;
  bucketsSynced: number;
  objectsSynced: number;
}> {
  if (cluster.paused) {
    throw new Error(
      'El clúster está pausado. Reanúdalo antes de cambiar el número de réplicas.',
    );
  }
  if (targetReplicas < 1) {
    throw new Error('El número de réplicas debe ser al menos 1.');
  }
  if (targetReplicas === cluster.replicationFactor) {
    throw new Error(
      `El clúster "${cluster.name}" ya tiene ${targetReplicas} réplica(s).`,
    );
  }
  const uniqueAgents = Array.from(new Set(targetAgents.filter(Boolean)));
  if (uniqueAgents.length < targetReplicas) {
    throw new Error(
      `Se necesitan ${targetReplicas} agentes distintos para ${targetReplicas} réplicas (seleccionados: ${uniqueAgents.length}).`,
    );
  }
  const selectedAgents = uniqueAgents.slice(0, targetReplicas);

  const tracker = makeProgressTracker(
    [
      'Preparar nuevo idLabel y etiquetar agentes destino',
      'Desplegar clúster Garage nuevo con nuevo rpc_secret y factor de replicación',
      'Conectar nodos nuevos y aplicar layout con zonas distintas',
      'Recrear buckets, importar keys y restaurar permisos',
      'Sincronizar y verificar todos los objetos por S3',
      'Redirigir Service S3 estable al nuevo clúster',
      'Limpiar clúster anterior, PVCs viejos y labels residuales',
    ],
    onProgress,
  );

  const oldLabelId = cluster.labelId;
  let newLabelId = '';
  const labeledNewAgents: string[] = [];
  let newNamespaceLabeled = false;
  let newManifestsApplied = false;
  let cutoverDone = false;

  try {
    // 1. Generate unique newLabelId and label target agents
    tracker.set(0, 'running', 'Generando nuevo idLabel y etiquetando agentes...');
    const [nodes, existingClusters] = await Promise.all([
      listNodes(),
      listGarageClusters(),
    ]);
    const existingIds = new Set<string>();
    for (const n of nodes) for (const id of n.k3gClusterIds) existingIds.add(id);
    for (const c of existingClusters) existingIds.add(c.labelId);
    newLabelId = generateClusterId(existingIds);

    for (const agent of selectedAgents) {
      await labelNodeForCluster(agent, newLabelId);
      labeledNewAgents.push(agent);
    }
    try {
      await labelNamespaceForCluster(cluster.namespace, newLabelId);
      newNamespaceLabeled = true;
    } catch {
      // Non-fatal
    }
    tracker.set(
      0,
      'ok',
      `Nuevo idLabel: tsure.io/k3g-${newLabelId} en ${selectedAgents.join(', ')}`,
    );

    // 2. Deploy new Garage generation
    tracker.set(
      1,
      'running',
      `Desplegando ${targetReplicas} pod(s) con replication_factor=${targetReplicas}...`,
    );
    const rpcSecret = generateHexSecret(32);
    const adminToken = generateHexSecret(32);
    const gen = buildMigrationGenerationManifests({
      cluster,
      newLabelId,
      targetReplicas,
      targetAgents: selectedAgents,
      rpcSecret,
      adminToken,
    });

    await runKubectl(['apply', '-f', '-'], {
      stdin: serializeManifestStream(gen.manifests),
      redact: [rpcSecret, adminToken],
      timeoutMs: 30_000,
    });
    newManifestsApplied = true;

    const readyNewPods: Array<{
      stsName: string;
      podName: string;
      podIp: string;
      nodeName: string;
      zone: string;
    }> = [];
    for (let i = 0; i < gen.stsNames.length; i += 1) {
      const stsName = gen.stsNames[i]!;
      const podInfo = await waitForMemberPodReady({
        namespace: cluster.namespace,
        stsName,
      });
      readyNewPods.push({
        stsName,
        ...podInfo,
        zone: buildMemberZoneName(i),
      });
    }
    tracker.set(
      1,
      'ok',
      `Pods nuevos Ready: ${readyNewPods.map((p) => `${p.podName}@${p.nodeName}`).join(', ')}`,
    );

    // 3. Connect new nodes and apply layout v1
    tracker.set(2, 'running', 'Conectando nodos nuevos y aplicando layout v1...');
    const newPrimaryPod = readyNewPods[0]!;
    const newNodeEntries: Array<{ nodeId: string; zone: string; podIp: string }> =
      [];
    for (const p of readyNewPods) {
      const nodeId = await getGarageNodeId(cluster.namespace, p.podName);
      newNodeEntries.push({ nodeId, zone: p.zone, podIp: p.podIp });
    }
    for (let i = 1; i < newNodeEntries.length; i += 1) {
      const peer = newNodeEntries[i]!;
      await connectGarageNode(
        cluster.namespace,
        newPrimaryPod.podName,
        peer.nodeId,
        peer.podIp,
      );
    }
    const capacity = toGarageCapacity(cluster.dataSize);
    for (const entry of newNodeEntries) {
      await assignGarageLayout(cluster.namespace, newPrimaryPod.podName, {
        nodeId: entry.nodeId,
        zone: entry.zone,
        capacity,
      });
    }
    await applyGarageLayout(cluster.namespace, newPrimaryPod.podName, 1);
    tracker.set(
      2,
      'ok',
      `Layout v1 aplicado (${targetReplicas} zonas distintas, ${capacity} c/u)`,
    );

    // 4. Recreate buckets, import keys & permissions
    tracker.set(3, 'running', 'Leyendo buckets y keys del clúster actual...');
    const [oldBuckets, oldKeys] = await Promise.all([
      listBuckets(cluster),
      listKeys(cluster, { includeSecrets: true }),
    ]);

    const newClusterProxy: GarageClusterInfo = {
      ...cluster,
      labelId: newLabelId,
      s3ServiceName: gen.tempS3ServiceName,
      members: readyNewPods.map((p, i) => ({
        statefulSetName: p.stsName,
        podName: p.podName,
        memberIndex: i,
        zone: p.zone,
        targetAgent: p.nodeName,
        scheduledNode: p.nodeName,
        phase: 'Running',
        ready: true,
        replicas: 1,
        readyReplicas: 1,
        podIp: p.podIp,
      })),
    };

    const bucketNames: string[] = [];
    for (const bucket of oldBuckets) {
      const primaryAlias = bucket.globalAliases[0];
      if (!primaryAlias) continue;
      await createBucket(newClusterProxy, primaryAlias);
      bucketNames.push(primaryAlias);
    }

    for (const key of oldKeys) {
      if (key.secretKey) {
        await importKey(cluster.namespace, newPrimaryPod.podName, {
          keyId: key.id,
          secretKey: key.secretKey,
          name: key.name,
        });
      }
      for (const perm of key.buckets) {
        const alias = perm.bucketAliases[0];
        if (!alias || !bucketNames.includes(alias)) continue;
        await updateBucketKeyPermissions(newClusterProxy, {
          bucketNameOrId: alias,
          keyId: key.id,
          read: perm.read,
          write: perm.write,
          owner: perm.owner,
        });
      }
    }
    tracker.set(
      3,
      'ok',
      `${bucketNames.length} bucket(s) y ${oldKeys.length} key(s) replicados`,
    );

    // 5. Copy & verify all S3 objects
    tracker.set(4, 'running', 'Sincronizando objetos por S3 entre clúster viejo y nuevo...');
    let objectsSynced = 0;

    if (bucketNames.length > 0) {
      const tempKeyName = `k3g-mig-${Date.now()}`;
      const oldMigKey = await createKey(cluster, tempKeyName);
      const newMigKey = await createKey(newClusterProxy, tempKeyName);

      try {
        for (const bName of bucketNames) {
          await updateBucketKeyPermissions(cluster, {
            bucketNameOrId: bName,
            keyId: oldMigKey.id,
            read: true,
            write: false,
            owner: false,
          });
          await updateBucketKeyPermissions(newClusterProxy, {
            bucketNameOrId: bName,
            keyId: newMigKey.id,
            read: true,
            write: true,
            owner: true,
          });
        }

    await withClusterS3Endpoint(cluster, async (oldEndpoint) => {
      await withS3PortForward(
        {
          namespace: cluster.namespace,
          serviceName: gen.tempS3ServiceName,
        },
        async (newEndpoint) => {
          const oldCreds = {
            endpoint: oldEndpoint,
            region: cluster.s3Region,
            accessKeyId: oldMigKey.id,
            secretAccessKey: oldMigKey.secretKey ?? '',
          };
          const newCreds = {
            endpoint: newEndpoint,
            region: cluster.s3Region,
            accessKeyId: newMigKey.id,
            secretAccessKey: newMigKey.secretKey ?? '',
          };

          for (const bName of bucketNames) {
            const sourceObjs = await listS3Objects(oldCreds, bName);
            for (const obj of sourceObjs) {
              const downloaded = await getS3Object(oldCreds, bName, obj.key);
              await putS3Object(
                newCreds,
                bName,
                obj.key,
                downloaded.data,
                downloaded.contentType,
              );
              objectsSynced += 1;
              tracker.emit(
                `Copiado ${bName}/${obj.key} (${objectsSynced} objeto(s))`,
              );
            }

            // Verify counts match
            const destObjs = await listS3Objects(newCreds, bName);
            if (destObjs.length < sourceObjs.length) {
              throw new Error(
                `Verificación fallida en bucket "${bName}": origen ${sourceObjs.length}, destino ${destObjs.length}.`,
              );
            }
          }
        },
      );
    });
      } finally {
        await deleteKey(cluster, oldMigKey.id).catch(() => {});
        await deleteKey(newClusterProxy, newMigKey.id).catch(() => {});
      }
    }
    tracker.set(
      4,
      'ok',
      `${objectsSynced} objeto(s) sincronizados y verificados en ${bucketNames.length} bucket(s)`,
    );

    // 6. Cutover stable S3 Service to new cluster (if not in Closed mode)
    tracker.set(5, 'running', `Actualizando acceso del clúster "${cluster.name}"...`);
    if (cluster.exposureType !== 'Closed') {
      await runKubectl(
        [
          '-n',
          cluster.namespace,
          'patch',
          'service',
          cluster.s3ServiceName,
          '--type=merge',
          '-p',
          JSON.stringify({
            metadata: {
              labels: {
                [K3G_CLUSTER_ID_LABEL_KEY]: newLabelId,
              },
              annotations: {
                [K3G_ID_ANNOTATION]: newLabelId,
                [K3G_RF_ANNOTATION]: String(targetReplicas),
                [AGENTS_ANNOTATION]: selectedAgents.join(','),
              },
            },
            spec: {
              selector: {
                [K3G_MANAGED_LABEL_KEY]: 'true',
                [K3G_CLUSTER_LABEL_KEY]: cluster.name,
                [K3G_CLUSTER_ID_LABEL_KEY]: newLabelId,
              },
            },
          }),
        ],
        { timeoutMs: 15_000 },
      );
    }
    cutoverDone = true;
    tracker.set(
      5,
      'ok',
      cluster.exposureType === 'Closed'
        ? `Nuevo clúster listo en modo Closed (RF=${targetReplicas})`
        : `Service "${cluster.s3ServiceName}" redirigido (RF=${targetReplicas})`,
    );

    // 7. Cleanup old resources, temp S3 service, old PVCs and old labels
    tracker.set(6, 'running', 'Eliminando clúster anterior, PVCs viejos y labels...');
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'delete',
        'service',
        gen.tempS3ServiceName,
        '--ignore-not-found=true',
      ],
      { timeoutMs: 20_000 },
    ).catch(() => {});

    const oldSelector = `${K3G_MANAGED_LABEL_KEY}=true,${K3G_CLUSTER_LABEL_KEY}=${cluster.name},${K3G_CLUSTER_ID_LABEL_KEY}=${oldLabelId}`;
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'delete',
        'statefulsets,services,configmaps,secrets,pvc',
        '-l',
        oldSelector,
        '--ignore-not-found=true',
      ],
      { timeoutMs: 45_000 },
    );

    const latestNodes = await listNodes();
    for (const node of latestNodes) {
      if (node.k3gClusterIds.includes(oldLabelId)) {
        await unlabelNodeForCluster(node.name, oldLabelId).catch(() => {});
      }
    }
    await unlabelNamespaceForCluster(cluster.namespace, oldLabelId).catch(
      () => {},
    );

    tracker.set(
      6,
      'ok',
      `Migración finalizada (nuevo idLabel: ${newLabelId}, limpieza completada)`,
    );

    return {
      newLabelId,
      bucketsSynced: bucketNames.length,
      objectsSynced,
    };
  } catch (err) {
    if (!cutoverDone && newLabelId) {
      if (newManifestsApplied) {
        const newSelector = `${K3G_CLUSTER_ID_LABEL_KEY}=${newLabelId}`;
        await runKubectl(
          [
            '-n',
            cluster.namespace,
            'delete',
            'statefulsets,services,configmaps,secrets,pvc',
            '-l',
            newSelector,
            '--ignore-not-found=true',
          ],
          { timeoutMs: 30_000 },
        ).catch(() => {});
      }
      if (newNamespaceLabeled) {
        await unlabelNamespaceForCluster(cluster.namespace, newLabelId).catch(
          () => {},
        );
      }
      for (const agent of labeledNewAgents) {
        await unlabelNodeForCluster(agent, newLabelId).catch(() => {});
      }
    }
    throw err;
  }
}

/**
 * Updates Garage layout capacity and cluster size metadata, plus best-effort PVC expansion.
 */
export async function resizeClusterStorage(
  cluster: GarageClusterInfo,
  newDataSize: string,
  onProgress?: ProgressCallback,
): Promise<{ pvcExpanded: boolean; warning?: string }> {
  const check = validateStorageSize(newDataSize);
  if (!check.valid) {
    throw new Error(check.error ?? 'Tamaño inválido.');
  }
  if (cluster.paused) {
    throw new Error(
      'El clúster está pausado. Reanúdalo para aplicar la nueva capacidad en el layout de Garage.',
    );
  }

  const tracker = makeProgressTracker(
    [
      'Actualizar capacidad en el layout de Garage',
      'Actualizar anotaciones de tamaño en Kubernetes',
      'Intentar expansión de PVCs existentes',
    ],
    onProgress,
  );

  const primaryPod = getActivePodName(cluster);
  const newCapacity = toGarageCapacity(newDataSize);

  tracker.set(0, 'running', `Asignando capacidad ${newCapacity} a ${cluster.members.length} nodo(s)...`);
  const currentVersion = await getGarageLayoutVersion(
    cluster.namespace,
    primaryPod,
  );
  for (const member of cluster.members) {
    if (!member.ready) continue;
    const nodeId = await getGarageNodeId(cluster.namespace, member.podName);
    await assignGarageLayout(cluster.namespace, primaryPod, {
      nodeId,
      zone: member.zone,
      capacity: newCapacity,
    });
  }
  await applyGarageLayout(cluster.namespace, primaryPod, currentVersion + 1);
  tracker.set(0, 'ok', `Layout v${currentVersion + 1} aplicado (${newCapacity})`);

  tracker.set(1, 'running', 'Guardando anotación tsure.io/k3g-data-size...');
  await runKubectl(
    [
      '-n',
      cluster.namespace,
      'annotate',
      'service',
      cluster.s3ServiceName,
      `${K3G_DATA_SIZE_ANNOTATION}=${newDataSize}`,
      '--overwrite',
    ],
    { timeoutMs: 12_000 },
  );
  for (const member of cluster.members) {
    await runKubectl(
      [
        '-n',
        cluster.namespace,
        'annotate',
        'statefulset',
        member.statefulSetName,
        `${K3G_DATA_SIZE_ANNOTATION}=${newDataSize}`,
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    ).catch(() => {});
  }
  tracker.set(1, 'ok', `Metadatos actualizados a ${newDataSize}`);

  tracker.set(2, 'running', 'Verificando expansión de PVC en StorageClass...');
  let pvcExpanded = true;
  let warning: string | undefined;
  for (const member of cluster.members) {
    const pvcName = `data-${member.statefulSetName}-0`;
    try {
      await runKubectl(
        [
          '-n',
          cluster.namespace,
          'patch',
          'pvc',
          pvcName,
          '--type=merge',
          '-p',
          JSON.stringify({
            spec: { resources: { requests: { storage: newDataSize } } },
          }),
        ],
        { timeoutMs: 12_000 },
      );
    } catch {
      pvcExpanded = false;
      warning =
        'Layout de Garage actualizado; el PVC en local-path no admite expansión en línea (toma efecto en nuevos PVCs o al mover de agente).';
    }
  }
  tracker.set(
    2,
    pvcExpanded ? 'ok' : 'warn',
    pvcExpanded
      ? `PVCs expandidos a ${newDataSize}`
      : (warning ?? 'PVC sin expansión en línea'),
  );

  // Verify cluster status
  await execGarage(cluster.namespace, primaryPod, ['status']).catch(() => {});

  return {
    pvcExpanded,
    ...(warning ? { warning } : {}),
  };
}
