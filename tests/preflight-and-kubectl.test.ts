import assert from 'node:assert/strict';
import test from 'node:test';
import { KubectlError, setKubectlExecutorForTesting } from '../src/services/kubectl.js';
import { listNamespacesMeta, listNodes } from '../src/services/nodes.js';
import { runPreFlight } from '../src/services/preflight.js';

const MOCK_NODES_JSON = JSON.stringify({
  items: [
    {
      metadata: {
        name: 'k3s-server',
        labels: {
          'node-role.kubernetes.io/control-plane': 'true',
          'kubernetes.io/hostname': 'k3s-server',
        },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'True' }],
        addresses: [{ type: 'InternalIP', address: '10.0.0.1' }],
        nodeInfo: { kubeletVersion: 'v1.31.2+k3s1', osImage: 'Ubuntu' },
      },
    },
    {
      metadata: {
        name: 'k3s-agent1',
        labels: {
          'kubernetes.io/hostname': 'k3s-agent1',
          'tsure.io/k3g-a1b2c3': 'true',
          'tsure.io/k3g-cluster': 'ignored-not-id',
        },
      },
      status: {
        conditions: [{ type: 'Ready', status: 'True' }],
        addresses: [{ type: 'InternalIP', address: '10.0.0.2' }],
        nodeInfo: { kubeletVersion: 'v1.31.2+k3s1', osImage: 'Ubuntu' },
      },
    },
  ],
});

const MOCK_NAMESPACES_JSON = JSON.stringify({
  items: [
    {
      metadata: { name: 'kube-system', labels: {} },
      status: { phase: 'Active' },
    },
    {
      metadata: { name: 'default', labels: {} },
      status: { phase: 'Active' },
    },
    {
      metadata: {
        name: 'mi-app',
        labels: {
          'tsure.io/managed': 'true',
          'tsure.io/k3g-a1b2c3': 'true',
        },
        annotations: {
          'tsure.io/description': 'App principal',
          'tsure.io/node-selector': 'kubernetes.io/hostname=k3s-agent1',
        },
      },
      status: { phase: 'Active' },
    },
  ],
});

test('listNodes extrae agentes y k3gClusterIds correctamente', async () => {
  setKubectlExecutorForTesting(async (args) => {
    if (args[0] === 'get' && args[1] === 'nodes') {
      return { stdout: MOCK_NODES_JSON, stderr: '', exitCode: 0 };
    }
    throw new Error(`Comando inesperado: ${args.join(' ')}`);
  });

  try {
    const nodes = await listNodes();
    assert.equal(nodes.length, 2);
    const agent = nodes.find((n) => n.name === 'k3s-agent1');
    assert.ok(agent);
    assert.equal(agent.isControlPlane, false);
    assert.deepEqual(agent.k3gClusterIds, ['a1b2c3']);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('listNamespacesMeta interpreta metadatos de k3access y labels k3g', async () => {
  setKubectlExecutorForTesting(async (args) => {
    if (args[0] === 'get' && args[1] === 'namespaces') {
      return { stdout: MOCK_NAMESPACES_JSON, stderr: '', exitCode: 0 };
    }
    throw new Error(`Comando inesperado: ${args.join(' ')}`);
  });

  try {
    const ns = await listNamespacesMeta();
    const miApp = ns.find((n) => n.name === 'mi-app');
    assert.ok(miApp);
    assert.equal(miApp.isManaged, true);
    assert.equal(miApp.nodeSelector, 'kubernetes.io/hostname=k3s-agent1');
    assert.deepEqual(miApp.k3gIds, ['a1b2c3']);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('runPreFlight pasa completamente con entorno saludable', async () => {
  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    if (cmd.startsWith('version --client')) {
      return {
        stdout: JSON.stringify({ clientVersion: { gitVersion: 'v1.31.2' } }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (cmd === 'config current-context') {
      return { stdout: 'k3s-homelab\n', stderr: '', exitCode: 0 };
    }
    if (cmd.startsWith('get nodes')) {
      return { stdout: MOCK_NODES_JSON, stderr: '', exitCode: 0 };
    }
    if (cmd.startsWith('auth can-i')) {
      return { stdout: 'yes\n', stderr: '', exitCode: 0 };
    }
    if (cmd.startsWith('get namespaces')) {
      return { stdout: MOCK_NAMESPACES_JSON, stderr: '', exitCode: 0 };
    }
    throw new Error(`Comando inesperado: ${cmd}`);
  });

  try {
    const res = await runPreFlight();
    assert.equal(res.ok, true);
    assert.equal(res.context, 'k3s-homelab');
    assert.equal(res.agents.length, 1);
    assert.equal(res.namespaces.length, 3);
    assert.equal(res.canManageWorkloads, true);
    assert.equal(res.canPatchNodes, true);
    assert.equal(res.canPatchNamespaces, true);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('runPreFlight falla con mensaje claro si kubectl no existe', async () => {
  setKubectlExecutorForTesting(async (args) => {
    throw new KubectlError({
      code: 'NOT_INSTALLED',
      message: 'No se encontró el binario "kubectl" en el PATH del sistema.',
      args,
    });
  });

  try {
    const res = await runPreFlight();
    assert.equal(res.ok, false);
    assert.equal(res.steps[0]?.status, 'error');
  } finally {
    setKubectlExecutorForTesting(null);
  }
});
