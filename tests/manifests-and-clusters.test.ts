import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGarageCluster,
  deleteGarageCluster,
  listGarageClusters,
  setGarageClusterPaused,
} from '../src/services/clusters.js';
import {
  parseGarageLayoutVersion,
  parseGarageNodeId,
  parseGaragePendingSyncItems,
  parseGarageStatus,
} from '../src/services/garageCli.js';
import { setKubectlExecutorForTesting } from '../src/services/kubectl.js';
import {
  buildClusterManifests,
  buildGarageToml,
  serializeManifestStream,
} from '../src/services/manifests.js';

test('buildClusterManifests genera tamaño personalizado, idLabel y 1 StatefulSet por réplica', () => {
  const { rpcSecret, adminToken, manifests } = buildClusterManifests({
    clusterName: 'media',
    namespace: 'mi-app',
    labelId: 'a1b2c3',
    replicationFactor: 2,
    agents: ['k3s-agent1', 'k3s-agent2'],
    dataSize: '25Gi',
    metaSize: '2Gi',
    exposureType: 'NodePort',
  });

  assert.equal(rpcSecret.length, 64);
  assert.equal(adminToken.length, 64);
  // Secret + ConfigMap + Headless Svc + S3 Svc + 2 StatefulSets = 6 manifests
  assert.equal(manifests.length, 6);

  const s3Svc = manifests.find(
    (m) =>
      m.kind === 'Service' &&
      (m.metadata as { name: string }).name === 'garage-media',
  ) as {
    spec: { type: string };
    metadata: { annotations: Record<string, string> };
  };
  assert.equal(s3Svc.spec.type, 'NodePort');
  assert.equal(s3Svc.metadata.annotations['tsure.io/k3g-data-size'], '25Gi');
  assert.equal(s3Svc.metadata.annotations['tsure.io/k3g-meta-size'], '2Gi');

  const sts0 = manifests.find(
    (m) =>
      m.kind === 'StatefulSet' &&
      (m.metadata as { name: string }).name === 'garage-media-0',
  ) as {
    spec: {
      replicas: number;
      volumeClaimTemplates: Array<{
        metadata: { name: string };
        spec: { resources: { requests: { storage: string } } };
      }>;
      template: {
        spec: {
          affinity: {
            nodeAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: {
                nodeSelectorTerms: Array<{
                  matchExpressions: Array<{ key: string; values?: string[] }>;
                }>;
              };
            };
          };
        };
      };
    };
  };

  assert.equal(sts0.spec.replicas, 1);
  const exprs =
    sts0.spec.template.spec.affinity.nodeAffinity
      .requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0]!
      .matchExpressions;
  assert.ok(exprs.some((e) => e.key === 'tsure.io/k3g-a1b2c3'));
  assert.ok(
    exprs.some(
      (e) =>
        e.key === 'kubernetes.io/hostname' &&
        e.values?.includes('k3s-agent1'),
    ),
  );
  assert.equal(
    sts0.spec.volumeClaimTemplates.find((v) => v.metadata.name === 'data')?.spec
      .resources.requests.storage,
    '25Gi',
  );
  assert.equal(
    sts0.spec.volumeClaimTemplates.find((v) => v.metadata.name === 'meta')?.spec
      .resources.requests.storage,
    '2Gi',
  );

  const stream = serializeManifestStream(manifests);
  assert.ok(stream.includes('\n---\n'));
  assert.ok(buildGarageToml({ replicationFactor: 2 }).includes('replication_factor = 2'));
});

test('parsers de garageCli interpretan node id, layout, status y workers', () => {
  assert.equal(
    parseGarageNodeId(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef@10.42.1.8:3901\n',
    ),
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  );

  assert.equal(
    parseGarageLayoutVersion(
      'Current cluster layout version: 3\nNo staged role changes\n',
    ),
    3,
  );

  const status = parseGarageStatus(`
==== HEALTHY NODES ====
ID                Hostname      Address          Tags               Zone    Capacity          DataAvail
aabbccdd11223344  garage-0-0    10.42.0.5:3901   []                 zona-0  10.0 GB           9.9 GB
==== FAILED NODES ====
eeff001122334455  garage-1-0    10.42.0.6:3901   []                 zona-1  10.0 GB           -
`);
  assert.equal(status.nodes.length, 2);
  assert.equal(status.nodes[0]?.alive, true);
  assert.equal(status.nodes[1]?.alive, false);

  assert.equal(
    parseGaragePendingSyncItems(
      'TID  State  Errors  Consec  LastError  Tranquility  Freeform\n1    Idle   0       0       -          2            Block resync\n',
    ),
    0,
  );
  assert.equal(
    parseGaragePendingSyncItems(
      'TID  State  Errors  Consec  LastError  Tranquility  Freeform\n1    Busy   0       0       -          2            Block resync (4 left)\n',
    ),
    1,
  );
});

test('createGarageCluster, listGarageClusters, pause y delete ejecutan comandos esperados', async () => {
  const executed: string[] = [];

  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    executed.push(cmd);

    if (cmd.startsWith('get nodes')) {
      return {
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'k3s-agent1',
                labels: { 'kubernetes.io/hostname': 'k3s-agent1' },
              },
              status: {
                conditions: [{ type: 'Ready', status: 'True' }],
                addresses: [{ type: 'InternalIP', address: '10.0.0.10' }],
                nodeInfo: { kubeletVersion: 'v1.31.2+k3s1', osImage: 'Ubuntu' },
              },
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.startsWith('get statefulsets') || cmd.startsWith('get services')) {
      return { stdout: JSON.stringify({ items: [] }), stderr: '', exitCode: 0 };
    }

    if (cmd.startsWith('get pods --all-namespaces')) {
      return { stdout: JSON.stringify({ items: [] }), stderr: '', exitCode: 0 };
    }

    if (cmd.includes('get pods -l tsure.io/k3g-member=garage-fotos-0')) {
      return {
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'garage-fotos-0-0',
                namespace: 'mi-app',
                labels: { 'tsure.io/k3g-member': 'garage-fotos-0' },
              },
              spec: { nodeName: 'k3s-agent1' },
              status: {
                phase: 'Running',
                podIP: '10.42.1.50',
                containerStatuses: [{ ready: true }],
              },
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('/garage -c /etc/garage.toml node id')) {
      return {
        stdout: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef@10.42.1.50:3901\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('/garage -c /etc/garage.toml status')) {
      return {
        stdout:
          '==== HEALTHY NODES ====\n0123456789abcdef garage-fotos-0-0 10.42.1.50:3901 [] zona-0 20G\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('/garage -c /etc/garage.toml key create')) {
      return {
        stdout:
          'Key name: fotos-key\nKey ID: GK1122334455667788\nSecret key: abcdef1234567890\n',
        stderr: '',
        exitCode: 0,
      };
    }

    return { stdout: '', stderr: '', exitCode: 0 };
  });

  try {
    const created = await createGarageCluster({
      name: 'fotos',
      namespace: 'mi-app',
      agents: ['k3s-agent1'],
      replicas: 1,
      dataSize: '20Gi',
      metaSize: '2Gi',
    });

    assert.equal(created.clusterName, 'fotos');
    assert.equal(created.namespace, 'mi-app');
    assert.equal(created.initialBucket, 'fotos');
    assert.equal(created.initialKeyName, 'fotos-key');
    assert.ok(
      executed.some((c) => c.includes('bucket create fotos')),
    );
    assert.ok(
      executed.some((c) => c.includes('key create fotos-key')),
    );
    assert.ok(
      executed.some((c) =>
        c.includes('bucket allow --read --write --owner fotos --key GK1122334455667788'),
      ),
    );
    assert.ok(
      executed.some((c) =>
        c.includes(`label node k3s-agent1 tsure.io/k3g-${created.labelId}=true`),
      ),
    );
    assert.ok(
      executed.some((c) =>
        c.includes(`label namespace mi-app tsure.io/k3g-${created.labelId}=true`),
      ),
    );
    assert.ok(
      executed.some((c) =>
        c.includes('layout assign -z zona-0 -c 20G'),
      ),
    );
    assert.ok(executed.some((c) => c.includes('layout apply --version 1')));

    // Test pause & delete
    const mockCluster = {
      name: 'fotos',
      namespace: 'mi-app',
      labelId: created.labelId,
      replicationFactor: 1,
      desiredReplicas: 1,
      readyReplicas: 1,
      paused: false,
      health: 'Healthy' as const,
      image: 'dxflrs/garage:v2.1.0',
      s3Region: 'garage',
      dataSize: '20Gi',
      metaSize: '2Gi',
      exposureType: 'ClusterIP' as const,
      s3ServiceName: 'garage-fotos',
      headlessServiceName: 'garage-fotos-headless',
      clusterIp: '10.43.0.20',
      nodePort: null,
      nodeIp: '10.0.0.10',
      internalEndpointUrl: 'http://garage-fotos.mi-app.svc.cluster.local:3900',
      nodeEndpointUrl: 'http://10.0.0.10:3900',
      endpointUrl: 'http://garage-fotos.mi-app.svc.cluster.local:3900',
      labeledAgents: ['k3s-agent1'],
      members: [
        {
          statefulSetName: 'garage-fotos-0',
          podName: 'garage-fotos-0-0',
          memberIndex: 0,
          zone: 'zona-0',
          targetAgent: 'k3s-agent1',
          scheduledNode: 'k3s-agent1',
          phase: 'Running',
          ready: true,
          replicas: 1,
          readyReplicas: 1,
          podIp: '10.42.1.50',
        },
      ],
      createdAt: '',
    };

    await setGarageClusterPaused(mockCluster, true);
    assert.ok(
      executed.some((c) =>
        c.includes('-n mi-app scale statefulset garage-fotos-0 --replicas=0'),
      ),
    );

    await deleteGarageCluster(mockCluster);
    assert.ok(
      executed.some((c) =>
        c.includes('-n mi-app delete pvc -l tsure.io/k3g=true,tsure.io/k3g-cluster=fotos'),
      ),
    );
    assert.ok(
      executed.some((c) =>
        c.includes(`label namespace mi-app tsure.io/k3g-${created.labelId}-`),
      ),
    );

    const listed = await listGarageClusters();
    assert.deepEqual(listed, []);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});
