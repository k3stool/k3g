import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import {
  listGarageClusters,
  setGarageClusterPaused,
} from '../services/clusters.js';
import { getWorkerAgents, listNamespacesMeta, listNodes } from '../services/nodes.js';
import type {
  GarageClusterInfo,
  NamespaceMeta,
  NodeAgentInfo,
  PreFlightResult,
  ProgressUpdate,
} from '../types/k8s.js';
import { AccessModal } from './AccessModal.js';
import { BackupModal } from './BackupModal.js';
import { BucketsModal } from './BucketsModal.js';
import { CreateClusterModal } from './CreateClusterModal.js';
import { DeleteClusterModal } from './DeleteClusterModal.js';
import { FooterBar, type FooterShortcut } from './FooterBar.js';
import { Header } from './Header.js';
import { InspectPodsModal } from './InspectPodsModal.js';
import { LabelsModal } from './LabelsModal.js';
import { ProgressView } from './ProgressView.js';
import { ReconfigureModal } from './ReconfigureModal.js';

export interface DashboardScreenProps {
  preFlight: PreFlightResult;
}

type ActiveModal =
  | null
  | 'create'
  | 'inspect'
  | 'labels'
  | 'pause'
  | 'reconfigure'
  | 'access'
  | 'buckets'
  | 'backup'
  | 'delete';

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

export const DashboardScreen: React.FC<DashboardScreenProps> = ({
  preFlight,
}) => {
  const { exit } = useApp();
  const [nodes, setNodes] = useState<NodeAgentInfo[]>(preFlight.nodes);
  const [namespaces, setNamespaces] = useState<NamespaceMeta[]>(
    preFlight.namespaces,
  );
  const [clusters, setClusters] = useState<GarageClusterInfo[]>([]);
  const [cursor, setCursor] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [modal, setModal] = useState<ActiveModal>(null);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  // Pause/Resume progress state
  const [pauseProgress, setPauseProgress] = useState<ProgressUpdate | null>(null);
  const [pauseDone, setPauseDone] = useState(false);
  const [pauseError, setPauseError] = useState<string | null>(null);
  const [pauseTitle, setPauseTitle] = useState('');

  const refreshData = useCallback(async () => {
    setRefreshing(true);
    try {
      const [freshNodes, freshNamespaces] = await Promise.all([
        listNodes(),
        listNamespacesMeta(),
      ]);
      const freshClusters = await listGarageClusters(freshNodes);
      setNodes(freshNodes);
      setNamespaces(freshNamespaces);
      setClusters(freshClusters);
      setCursor((c) =>
        freshClusters.length === 0 ? 0 : Math.min(c, freshClusters.length - 1),
      );
      setLastSync(new Date());
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  useEffect(() => {
    if (modal !== null) return;
    const timer = setInterval(() => {
      void refreshData();
    }, 5_000);
    return () => clearInterval(timer);
  }, [modal, refreshData]);

  const selectedCluster = clusters[cursor] ?? null;
  const workerAgents = getWorkerAgents(nodes);
  const headerAgents = workerAgents.length > 0 ? workerAgents : nodes;

  const triggerPauseToggle = (cluster: GarageClusterInfo) => {
    const nextPaused = !cluster.paused;
    setPauseTitle(
      `${nextPaused ? 'Pausando' : 'Reanudando'} clúster "${cluster.name}"`,
    );
    setPauseProgress(null);
    setPauseDone(false);
    setPauseError(null);
    setModal('pause');

    setGarageClusterPaused(cluster, nextPaused, (upd) => setPauseProgress(upd))
      .then(() => {
        setPauseDone(true);
      })
      .catch((err) => {
        setPauseError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (modal === 'pause') {
      if ((pauseDone || pauseError) && (key.return || key.escape)) {
        const msg = pauseDone
          ? `${pauseTitle} — completado.`
          : null;
        setModal(null);
        if (msg) setStatusMessage({ type: 'success', text: msg });
        void refreshData();
      }
      return;
    }

    if (modal !== null) {
      return;
    }

    if (key.escape || input === 'q' || input === 'Q') {
      exit();
      return;
    }

    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(Math.max(0, clusters.length - 1), c + 1));
      return;
    }

    const lower = input.toLowerCase();

    if (lower === 'u') {
      setStatusMessage({ type: 'info', text: 'Refrescando estado del clúster...' });
      void refreshData();
      return;
    }
    if (lower === 'n') {
      setStatusMessage(null);
      setModal('create');
      return;
    }
    if (lower === 'l') {
      setStatusMessage(null);
      setModal('labels');
      return;
    }

    if (!selectedCluster) return;

    if (key.return) {
      setStatusMessage(null);
      setModal('inspect');
      return;
    }
    if (lower === 'p') {
      setStatusMessage(null);
      triggerPauseToggle(selectedCluster);
      return;
    }
    if (lower === 'r') {
      setStatusMessage(null);
      setModal('reconfigure');
      return;
    }
    if (lower === 'a') {
      setStatusMessage(null);
      setModal('access');
      return;
    }
    if (lower === 'k') {
      setStatusMessage(null);
      setModal('buckets');
      return;
    }
    if (lower === 'b') {
      setStatusMessage(null);
      setModal('backup');
      return;
    }
    if (lower === 'x') {
      setStatusMessage(null);
      setModal('delete');
    }
  });

  const hasSelection = selectedCluster !== null;

  const shortcuts: FooterShortcut[] = [
    { key: 'n', label: 'Nuevo' },
    { key: 'Enter', label: 'Pods', disabled: !hasSelection },
    { key: 'r', label: 'Reconfig', disabled: !hasSelection },
    { key: 'a', label: 'Acceso', disabled: !hasSelection },
    { key: 'k', label: 'Buckets', disabled: !hasSelection },
    { key: 'b', label: 'Backup', disabled: !hasSelection },
    {
      key: 'p',
      label: selectedCluster?.paused ? 'Reanudar' : 'Pausar',
      disabled: !hasSelection,
      color: 'yellow',
    },
    { key: 'l', label: 'Labels' },
    { key: 'x', label: 'Eliminar', disabled: !hasSelection, color: 'red' },
    { key: 'u', label: 'Refrescar' },
    { key: 'Q', label: 'Salir', color: 'gray' },
  ];

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header
        context={preFlight.context}
        clusterVersion={preFlight.clusterVersion}
        agents={headerAgents}
        clusterCount={clusters.length}
        lastSync={lastSync}
        refreshing={refreshing}
      />

      {modal === 'create' ? (
        <Box marginY={1}>
          <CreateClusterModal
            nodes={nodes}
            namespaces={namespaces}
            onDone={(msg) => {
              setModal(null);
              setStatusMessage({ type: 'success', text: msg });
              void refreshData();
            }}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'inspect' && selectedCluster ? (
        <Box marginY={1}>
          <InspectPodsModal
            cluster={selectedCluster}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'labels' ? (
        <Box marginY={1}>
          <LabelsModal
            nodes={nodes}
            highlightedLabelId={selectedCluster?.labelId}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'pause' ? (
        <Box marginY={1}>
          <ProgressView
            title={pauseTitle}
            progress={pauseProgress}
            done={pauseDone}
            error={pauseError}
            summary={`${pauseTitle} — listo.`}
          />
        </Box>
      ) : modal === 'reconfigure' && selectedCluster ? (
        <Box marginY={1}>
          <ReconfigureModal
            cluster={selectedCluster}
            nodes={nodes}
            namespaceMeta={
              namespaces.find((ns) => ns.name === selectedCluster.namespace) ??
              null
            }
            onDone={(msg) => {
              setModal(null);
              setStatusMessage({ type: 'success', text: msg });
              void refreshData();
            }}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'access' && selectedCluster ? (
        <Box marginY={1}>
          <AccessModal
            cluster={selectedCluster}
            onRefreshCluster={refreshData}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'buckets' && selectedCluster ? (
        <Box marginY={1}>
          <BucketsModal
            cluster={selectedCluster}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'backup' && selectedCluster ? (
        <Box marginY={1}>
          <BackupModal
            cluster={selectedCluster}
            onDone={(msg) => {
              setModal(null);
              setStatusMessage({ type: 'success', text: msg });
            }}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'delete' && selectedCluster ? (
        <Box marginY={1}>
          <DeleteClusterModal
            cluster={selectedCluster}
            onDone={(msg) => {
              setModal(null);
              setStatusMessage({ type: 'success', text: msg });
              void refreshData();
            }}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
          paddingY={1}
          marginY={1}
        >
          <Text bold dimColor>
            {'  '}
            {pad('CLÚSTER', 16)}
            {pad('NAMESPACE', 14)}
            {pad('LABEL ID', 10)}
            {pad('ESTADO', 12)}
            {pad('RÉPLICAS', 10)}
            {pad('TAMAÑO', 9)}
            {pad('EXPOSICIÓN', 18)}
          </Text>
          <Text dimColor>{'─'.repeat(91)}</Text>

          {clusters.length === 0 ? (
            <Box paddingY={1} flexDirection="column">
              <Text dimColor>
                No hay clústeres de Garage gestionados por k3g (tsure.io/k3g=true).
              </Text>
              <Text color="cyan">
                Pulsa (n) para crear el primero o (l) para inspeccionar los agentes.
              </Text>
            </Box>
          ) : (
            clusters.map((cluster, idx) => {
              const selected = idx === cursor;
              const healthColor =
                cluster.health === 'Healthy'
                  ? 'green'
                  : cluster.health === 'Paused'
                    ? 'gray'
                    : cluster.health === 'Degraded' || cluster.health === 'Pending'
                      ? 'yellow'
                      : 'cyan';
              const healthIcon =
                cluster.health === 'Healthy'
                  ? '●'
                  : cluster.health === 'Paused'
                    ? '⏸'
                    : '◐';
              const exposureLabel =
                cluster.exposureType === 'Closed'
                  ? 'Closed'
                  : cluster.exposureType === 'NodePort'
                    ? `NodePort:${cluster.nodePort ?? '?'}`
                    : 'ClusterIP';

              return (
                <Box key={`${cluster.namespace}/${cluster.name}`}>
                  <Text color={selected ? 'cyan' : undefined} bold={selected}>
                    {selected ? '▸ ' : '  '}
                    {pad(cluster.name, 16)}
                  </Text>
                  <Text color={selected ? 'white' : 'gray'}>
                    {pad(cluster.namespace, 14)}
                  </Text>
                  <Text color="green">{pad(cluster.labelId, 10)}</Text>
                  <Text color={healthColor}>
                    {pad(`${healthIcon} ${cluster.health}`, 12)}
                  </Text>
                  <Text>
                    {pad(
                      `${cluster.readyReplicas}/${cluster.desiredReplicas} (RF${cluster.replicationFactor})`,
                      10,
                    )}
                  </Text>
                  <Text dimColor={!selected}>{pad(cluster.dataSize, 9)}</Text>
                  <Text
                    color={
                      cluster.exposureType === 'Closed'
                        ? 'gray'
                        : cluster.exposureType === 'NodePort'
                          ? 'yellow'
                          : 'cyan'
                    }
                  >
                    {pad(exposureLabel, 18)}
                  </Text>
                </Box>
              );
            })
          )}
        </Box>
      )}

      {modal === null ? (
        <FooterBar shortcuts={shortcuts} statusMessage={statusMessage} />
      ) : null}
    </Box>
  );
};
