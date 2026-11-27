import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BACKUP_PROVIDERS,
  resolveSafeBackupObjectPath,
  runLocalBackup,
} from '../src/services/backup.js';
import { setKubectlExecutorForTesting } from '../src/services/kubectl.js';
import {
  moveMemberToAgent,
  resizeClusterStorage,
} from '../src/services/reconfigure.js';
import type { GarageClusterInfo } from '../src/types/k8s.js';

function makeCluster(): GarageClusterInfo {
  return {
    name: 'media',
    namespace: 'mi-app',
    labelId: 'a1b2c3',
    replicationFactor: 1,
    desiredReplicas: 1,
    readyReplicas: 1,
    paused: false,
    health: 'Healthy',
    image: 'dxflrs/garage:v2.1.0',
    s3Region: 'garage',
    dataSize: '10Gi',
    metaSize: '1Gi',
    exposureType: 'ClusterIP',
    s3ServiceName: 'garage-media',
    headlessServiceName: 'garage-media-headless',
    clusterIp: '10.43.0.20',
    nodePort: null,
    nodeIp: '10.0.0.10',
    internalEndpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
    nodeEndpointUrl: 'http://10.0.0.10:3900',
    endpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
    labeledAgents: ['k3s-agent1'],
    members: [
      {
        statefulSetName: 'garage-media-0',
        podName: 'garage-media-0-0',
        memberIndex: 0,
        zone: 'zona-0',
        targetAgent: 'k3s-agent1',
        scheduledNode: 'k3s-agent1',
        phase: 'Running',
        ready: true,
        replicas: 1,
        readyReplicas: 1,
        podIp: '10.42.1.10',
      },
    ],
    createdAt: '',
  };
}

test('moveMemberToAgent sigue el método A (etiquetar, conectar, layout, sync y limpiar)', async () => {
  const executed: string[] = [];
  const progressEvents: number[] = [];

  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    executed.push(cmd);

    if (cmd.includes('get pods -l tsure.io/k3g-member=garage-media-1')) {
      return {
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'garage-media-1-0',
                namespace: 'mi-app',
              },
              spec: { nodeName: 'k3s-agent2' },
              status: {
                phase: 'Running',
                podIP: '10.42.2.20',
                containerStatuses: [{ ready: true }],
              },
            },
          ],
        }),
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('exec garage-media-0-0') && cmd.includes('node id')) {
      return {
        stdout: '1111111111111111111111111111111111111111111111111111111111111111@10.42.1.10:3901\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('exec garage-media-1-0') && cmd.includes('node id')) {
      return {
        stdout: '2222222222222222222222222222222222222222222222222222222222222222@10.42.2.20:3901\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('layout show')) {
      return {
        stdout: 'Current cluster layout version: 1\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes('worker list')) {
      return {
        stdout: 'TID State Errors Consec LastError Tranquility Freeform\n1 Idle 0 0 - 2 Block resync\n',
        stderr: '',
        exitCode: 0,
      };
    }

    if (cmd.includes(' status')) {
      return {
        stdout: '==== HEALTHY NODES ====\n2222222222222222 garage-media-1-0 10.42.2.20:3901 [] zona-0 10G\n',
        stderr: '',
        exitCode: 0,
      };
    }

    return { stdout: '', stderr: '', exitCode: 0 };
  });

  try {
    const cluster = makeCluster();
    const res = await moveMemberToAgent(
      cluster,
      cluster.members[0]!,
      'k3s-agent2',
      (p) => progressEvents.push(p.percent),
    );

    assert.equal(res.newStatefulSetName, 'garage-media-1');
    assert.equal(res.newPodName, 'garage-media-1-0');
    assert.ok(progressEvents.includes(100));
    assert.ok(
      executed.some((c) => c.includes('label node k3s-agent2 tsure.io/k3g-a1b2c3=true')),
    );
    assert.ok(
      executed.some((c) => c.includes('node connect 2222222222222222222222222222222222222222222222222222222222222222@10.42.2.20:3901')),
    );
    assert.ok(executed.some((c) => c.includes('layout remove 1111111111111111')));
    assert.ok(executed.some((c) => c.includes('layout apply --version 2')));
    assert.ok(executed.some((c) => c.includes('delete statefulset garage-media-0')));
    assert.ok(
      executed.some((c) => c.includes('label node k3s-agent1 tsure.io/k3g-a1b2c3-')),
    );
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('resizeClusterStorage actualiza capacidad en layout y anotaciones', async () => {
  const executed: string[] = [];

  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    executed.push(cmd);
    if (cmd.includes('layout show')) {
      return { stdout: 'Current cluster layout version: 2\n', stderr: '', exitCode: 0 };
    }
    if (cmd.includes('node id')) {
      return {
        stdout: '1111111111111111111111111111111111111111111111111111111111111111@10.42.1.10:3901\n',
        stderr: '',
        exitCode: 0,
      };
    }
    if (cmd.includes('patch pvc')) {
      throw new Error('storageclass does not support expansion');
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  try {
    const res = await resizeClusterStorage(makeCluster(), '30Gi');
    assert.equal(res.pvcExpanded, false);
    assert.ok(res.warning);
    assert.ok(executed.some((c) => c.includes('layout assign -z zona-0 -c 30G')));
    assert.ok(executed.some((c) => c.includes('layout apply --version 3')));
    assert.ok(executed.some((c) => c.includes('tsure.io/k3g-data-size=30Gi')));
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('backup local guarda manifest.json y protege contra path traversal', async () => {
  assert.equal(BACKUP_PROVIDERS[0]?.id, 'local');

  const safePath = resolveSafeBackupObjectPath('/tmp/bkp', '../../etc/passwd');
  assert.equal(safePath, '/tmp/bkp/etc/passwd');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'k3g-bkp-test-'));
  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('bucket list') || cmd.includes('key list')) {
      return { stdout: 'ID\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  try {
    const result = await runLocalBackup(makeCluster(), { baseDir: tmpDir });
    assert.equal(result.bucketCount, 0);
    assert.equal(result.objectCount, 0);
    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.tool, 'k3g');
    assert.equal(manifest.cluster.name, 'media');
  } finally {
    setKubectlExecutorForTesting(null);
    await rm(tmpDir, { recursive: true, force: true });
  }
});
