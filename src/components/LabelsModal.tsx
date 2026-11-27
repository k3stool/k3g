import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { NodeAgentInfo } from '../types/k8s.js';
import { buildNodeLabelKey } from '../utils/validation.js';

export interface LabelsModalProps {
  nodes: NodeAgentInfo[];
  highlightedLabelId?: string | null;
  onClose: () => void;
}

const SYSTEM_PREFIXES = [
  'kubernetes.io/',
  'beta.kubernetes.io/',
  'node.kubernetes.io/',
  'node-role.kubernetes.io/',
  'k3s.io/',
];

function isSystemLabel(key: string): boolean {
  return SYSTEM_PREFIXES.some((p) => key.startsWith(p));
}

export const LabelsModal: React.FC<LabelsModalProps> = ({
  nodes,
  highlightedLabelId,
  onClose,
}) => {
  const [showSystem, setShowSystem] = useState(false);
  const [cursor, setCursor] = useState(0);

  const highlightKey =
    highlightedLabelId && highlightedLabelId !== '-'
      ? buildNodeLabelKey(highlightedLabelId)
      : null;

  useInput((input, key) => {
    if (key.escape || input === 'q' || input === 'Q') {
      onClose();
      return;
    }
    if (input === 's' || input === 'S') {
      setShowSystem((prev) => !prev);
      return;
    }
    if (key.upArrow || input === 'k') {
      setCursor((c) => Math.max(0, c - 1));
    } else if (key.downArrow || input === 'j') {
      setCursor((c) => Math.min(Math.max(0, nodes.length - 1), c + 1));
    }
  });

  const selectedNode = nodes[cursor] ?? null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Panel de Agentes y Labels del Clúster
      </Text>
      {highlightKey ? (
        <Text dimColor>
          Resaltando clúster seleccionado:{' '}
          <Text color="green" bold>
            {highlightKey}=true
          </Text>
        </Text>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        {nodes.map((node, idx) => {
          const isSelected = idx === cursor;
          const entries = Object.entries(node.labels)
            .filter(([k]) => showSystem || !isSystemLabel(k))
            .sort(([a], [b]) => a.localeCompare(b));

          return (
            <Box key={node.name} flexDirection="column" marginBottom={1}>
              <Text>
                <Text color={isSelected ? 'cyan' : 'gray'} bold={isSelected}>
                  {isSelected ? '▸ ' : '  '}
                  {node.name}
                </Text>
                <Text dimColor> ({node.roles.join(',')}) · </Text>
                <Text color={node.ready ? 'green' : 'red'}>{node.status}</Text>
                <Text dimColor> · {node.internalIp}</Text>
              </Text>
              {entries.length === 0 ? (
                <Text dimColor>    (sin labels personalizados)</Text>
              ) : (
                <Box flexDirection="column" marginLeft={4}>
                  {entries.map(([k, v]) => {
                    const isMatch = highlightKey !== null && k === highlightKey;
                    const isK3g = k.startsWith('tsure.io/k3g-');
                    const isTsure = k.startsWith('tsure.io/');
                    return (
                      <Text
                        key={k}
                        bold={isMatch}
                        color={
                          isMatch
                            ? 'green'
                            : isK3g
                              ? 'cyan'
                              : isTsure
                                ? 'yellow'
                                : 'gray'
                        }
                      >
                        {isMatch ? '★ ' : '• '}
                        {k}={v}
                      </Text>
                    );
                  })}
                </Box>
              )}
            </Box>
          );
        })}
      </Box>

      {selectedNode ? (
        <Text dimColor>
          Nodo activo: {selectedNode.name} ({selectedNode.k3gClusterIds.length} clúster(es) k3g)
        </Text>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          (↑/↓) Navegar · (s) {showSystem ? 'Ocultar' : 'Mostrar'} labels de sistema · (Esc/Q) Cerrar
        </Text>
      </Box>
    </Box>
  );
};
