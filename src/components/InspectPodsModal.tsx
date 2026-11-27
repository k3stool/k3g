import React from 'react';
import { Box, Text, useInput } from 'ink';
import type { GarageClusterInfo } from '../types/k8s.js';
import { buildNodeLabelKey } from '../utils/validation.js';

export interface InspectPodsModalProps {
  cluster: GarageClusterInfo;
  onClose: () => void;
}

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

export const InspectPodsModal: React.FC<InspectPodsModalProps> = ({
  cluster,
  onClose,
}) => {
  useInput((input, key) => {
    if (key.escape || key.return || input === 'q' || input === 'Q') {
      onClose();
    }
  });

  const labelKey = buildNodeLabelKey(cluster.labelId);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Pods y Agentes — Clúster Garage "{cluster.name}"
      </Text>

      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text dimColor>Namespace: </Text>
          <Text bold>{cluster.namespace}</Text>
          <Text dimColor>  │  Label ID: </Text>
          <Text bold color="green">
            {labelKey}
          </Text>
          <Text dimColor>  │  RF: </Text>
          <Text bold>{cluster.replicationFactor}</Text>
          <Text dimColor>  │  Tamaño: </Text>
          <Text bold>{cluster.dataSize}</Text>
          <Text dimColor> (meta {cluster.metaSize})</Text>
        </Text>
        <Text>
          <Text dimColor>Exposición: </Text>
          <Text
            bold
            color={
              cluster.exposureType === 'Closed'
                ? 'gray'
                : cluster.exposureType === 'NodePort'
                  ? 'yellow'
                  : 'cyan'
            }
          >
            {cluster.exposureType === 'Closed'
              ? 'Closed (Sin acceso fijo)'
              : cluster.exposureType === 'NodePort'
                ? 'NodePort (Local)'
                : 'ClusterIP (Privado)'}
          </Text>
          <Text dimColor>  │  URL: </Text>
          <Text>{cluster.endpointUrl || 'Sin acceso fijo'}</Text>
        </Text>
        {cluster.nodeEndpointUrl && cluster.nodeEndpointUrl !== cluster.endpointUrl ? (
          <Text>
            <Text dimColor>URL IP nodo: </Text>
            <Text color="cyan">{cluster.nodeEndpointUrl}</Text>
          </Text>
        ) : null}
        <Text>
          <Text dimColor>Imagen: </Text>
          <Text dimColor>{cluster.image}</Text>
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold dimColor>
          {pad('POD', 26)}
          {pad('AGENTE', 18)}
          {pad('ZONA', 10)}
          {pad('ESTADO', 12)}
          {pad('IP POD', 16)}
        </Text>
        <Text dimColor>{'─'.repeat(82)}</Text>
        {cluster.members.length === 0 ? (
          <Text color="yellow">No se encontraron StatefulSets miembros.</Text>
        ) : (
          cluster.members.map((m) => {
            const agent = m.scheduledNode ?? m.targetAgent;
            const statusText =
              m.replicas === 0
                ? 'Paused'
                : m.ready
                  ? '● Ready'
                  : `◐ ${m.phase}`;
            const statusColor =
              m.replicas === 0
                ? 'gray'
                : m.ready
                  ? 'green'
                  : m.phase === 'Pending'
                    ? 'yellow'
                    : 'cyan';
            return (
              <Box key={m.statefulSetName}>
                <Text>{pad(m.podName, 26)}</Text>
                <Text color="cyan">{pad(agent, 18)}</Text>
                <Text>{pad(m.zone, 10)}</Text>
                <Text color={statusColor}>{pad(statusText, 12)}</Text>
                <Text dimColor>{pad(m.podIp ?? '-', 16)}</Text>
              </Box>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          Agentes etiquetados ({labelKey}):{' '}
          {cluster.labeledAgents.length > 0
            ? cluster.labeledAgents.join(', ')
            : 'Ninguno'}
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text dimColor>Pulsa Enter o Esc para volver al menú principal.</Text>
      </Box>
    </Box>
  );
};
