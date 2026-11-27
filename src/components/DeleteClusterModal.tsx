import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { runLocalBackup } from '../services/backup.js';
import { deleteGarageCluster } from '../services/clusters.js';
import type { GarageClusterInfo, ProgressUpdate } from '../types/k8s.js';
import { buildNodeLabelKey, formatBytes } from '../utils/validation.js';
import { ProgressView } from './ProgressView.js';

export interface DeleteClusterModalProps {
  cluster: GarageClusterInfo;
  onDone: (message: string) => void;
  onCancel: () => void;
}

type DeleteStage =
  | 'ask-backup'
  | 'running-backup'
  | 'confirm-name'
  | 'deleting';

export const DeleteClusterModal: React.FC<DeleteClusterModalProps> = ({
  cluster,
  onDone,
  onCancel,
}) => {
  const [stage, setStage] = useState<DeleteStage>('ask-backup');
  const [choiceCursor, setChoiceCursor] = useState(0);
  const [typedName, setTypedName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Backup progress
  const [bkpProgress, setBkpProgress] = useState<ProgressUpdate | null>(null);
  const [bkpDone, setBkpDone] = useState(false);
  const [bkpError, setBkpError] = useState<string | null>(null);
  const [bkpSummary, setBkpSummary] = useState<string | null>(null);

  // Delete progress
  const [delProgress, setDelProgress] = useState<ProgressUpdate | null>(null);
  const [delDone, setDelDone] = useState(false);
  const [delError, setDelError] = useState<string | null>(null);

  const startBackupBeforeDelete = () => {
    setStage('running-backup');
    setBkpProgress(null);
    setBkpDone(false);
    setBkpError(null);
    setBkpSummary(null);

    runLocalBackup(cluster, {}, (u) => setBkpProgress(u))
      .then((res) => {
        setBkpSummary(
          `Backup guardado en ${res.backupDir} (${res.objectCount} objeto(s), ${formatBytes(res.totalBytes)}). Pulsa Enter para confirmar eliminación.`,
        );
        setBkpDone(true);
      })
      .catch((err) => {
        setBkpError(err instanceof Error ? err.message : String(err));
      });
  };

  const startDelete = () => {
    setStage('deleting');
    setDelProgress(null);
    setDelDone(false);
    setDelError(null);

    deleteGarageCluster(cluster, (u) => setDelProgress(u))
      .then(() => {
        setDelDone(true);
      })
      .catch((err) => {
        setDelError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (stage === 'running-backup') {
      if (bkpDone && key.return) {
        setStage('confirm-name');
        return;
      }
      if ((bkpDone || bkpError) && key.escape) {
        onCancel();
        return;
      }
      if (bkpError && key.return) {
        onCancel();
      }
      return;
    }

    if (stage === 'deleting') {
      if ((delDone || delError) && (key.return || key.escape)) {
        if (delDone) {
          onDone(
            `Clúster "${cluster.name}" eliminado y labels (${buildNodeLabelKey(cluster.labelId)}) limpiados.`,
          );
        } else {
          onCancel();
        }
      }
      return;
    }

    if (stage === 'ask-backup') {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.upArrow || input === 'k') {
        setChoiceCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow || input === 'j') {
        setChoiceCursor((c) => Math.min(2, c + 1));
      } else if (key.return) {
        setErrorMsg(null);
        if (choiceCursor === 0) {
          if (cluster.paused) {
            setErrorMsg(
              'El clúster está pausado y no se puede respaldar apagado. Reanúdalo primero o elige eliminar sin backup.',
            );
            return;
          }
          startBackupBeforeDelete();
        } else if (choiceCursor === 1) {
          setStage('confirm-name');
        } else {
          onCancel();
        }
      }
      return;
    }

    if (stage === 'confirm-name') {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.return) {
        if (typedName.trim() !== cluster.name) {
          setErrorMsg(
            `El nombre no coincide. Escribe exactamente "${cluster.name}".`,
          );
          return;
        }
        startDelete();
        return;
      }
      if (key.backspace || key.delete) {
        setTypedName((prev) => prev.slice(0, -1));
        setErrorMsg(null);
        return;
      }
      if (input && !key.ctrl && !key.meta && input.length === 1) {
        setTypedName((prev) => prev + input);
        setErrorMsg(null);
      }
    }
  });

  if (stage === 'running-backup') {
    return (
      <ProgressView
        title={`Backup previo antes de eliminar "${cluster.name}"`}
        progress={bkpProgress}
        done={bkpDone}
        error={bkpError}
        summary={bkpSummary}
      />
    );
  }

  if (stage === 'deleting') {
    return (
      <ProgressView
        title={`Eliminando clúster Garage "${cluster.name}"`}
        progress={delProgress}
        done={delDone}
        error={delError}
        summary={`Clúster "${cluster.name}" eliminado con limpieza completa de PVCs y labels.`}
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="red"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="red">
        ⚠ Eliminar clúster Garage "{cluster.name}" ({cluster.namespace})
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text>Esta acción eliminará permanentemente:</Text>
        <Text>• {cluster.members.length} StatefulSet(s) y sus PVCs de metadata/datos ({cluster.dataSize})</Text>
        <Text>• Services ({cluster.s3ServiceName}, {cluster.headlessServiceName}), ConfigMap y Secret RPC</Text>
        <Text>• Labels {buildNodeLabelKey(cluster.labelId)} en nodos y namespace</Text>
      </Box>

      {stage === 'ask-backup' ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="yellow">
            ¿Deseas realizar un backup local antes de eliminar el clúster?
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {[
              'Sí, hacer backup local primero y luego confirmar eliminación',
              'No, continuar directamente a la confirmación sin backup',
              'Cancelar eliminación',
            ].map((label, idx) => {
              const selected = idx === choiceCursor;
              return (
                <Text
                  key={label}
                  color={
                    selected ? (idx === 1 ? 'red' : 'cyan') : undefined
                  }
                  bold={selected}
                >
                  {selected ? '▸ ' : '  '}
                  {label}
                </Text>
              );
            })}
          </Box>
        </Box>
      ) : null}

      {stage === 'confirm-name' ? (
        <Box flexDirection="column" marginTop={1}>
          {bkpSummary ? (
            <Text color="green">✓ Backup previo completado.</Text>
          ) : null}
          <Text>
            Escribe el nombre exacto del clúster (
            <Text bold color="red">
              {cluster.name}
            </Text>
            ) para confirmar la eliminación definitiva:
          </Text>
          <Box marginTop={1}>
            <Text color="red" bold>
              &gt; {typedName}
              <Text inverse> </Text>
            </Text>
          </Box>
        </Box>
      ) : null}

      {errorMsg ? (
        <Box marginTop={1}>
          <Text color="red">✗ {errorMsg}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>(Enter) Confirmar · (Esc) Cancelar</Text>
      </Box>
    </Box>
  );
};
