import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { DesignMemoryGraph, DesignMemoryRecord } from './types';

export function DesignMemoryGraphView({ records, selectedId, onSelect }: {
  records: DesignMemoryRecord[];
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const [graph, setGraph] = useState<{ records: DesignMemoryRecord[]; result: DesignMemoryGraph }>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!records.length) return;
    let active = true;
    setError('');
    const items = records.map(({ id, kind, scope, projectId, sourceId, tags }) => ({ id, kind, scope, projectId, sourceId, tags }));
    void invoke<DesignMemoryGraph>('desktop_harness_capability', { request: { operation: 'design_memory_graph', records: items } })
      .then(result => { if (active) setGraph({ records, result }); })
      .catch(() => { if (active) setError('关系图暂时无法加载，仍可在列表中管理这些记忆。'); });
    return () => { active = false; };
  }, [records]);

  if (!records.length) return null;
  if (error) return <p role="status" className="workbench-memory__notice">{error}</p>;
  const edges = graph?.records === records ? graph.result.edges : undefined;
  const positions = new Map(records.map((record, index) => {
    const angle = 2 * Math.PI * index / records.length - Math.PI / 2;
    return [record.id, records.length === 1 ? { x: 50, y: 50 } : {
      x: 50 + 41 * Math.cos(angle), y: 50 + 40 * Math.sin(angle),
    }];
  }));
  return <div className="workbench-memory__graph">
    <p className="workbench-memory__meta">显示前 {records.length} 条记忆。连线表示同一范围内来源相同或标签相同。</p>
    <div className="workbench-memory__graph-map" aria-label="设计记忆关系图" aria-busy={!edges}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {edges?.map(edge => {
          const first = positions.get(edge.a), second = positions.get(edge.b);
          if (!first || !second) return null;
          return <line key={JSON.stringify([edge.a, edge.b])} x1={first.x} y1={first.y} x2={second.x} y2={second.y}
            vectorEffect="non-scaling-stroke" data-selected={edge.a === selectedId || edge.b === selectedId} />;
        })}
      </svg>
      {records.map((record, index) => {
        const point = positions.get(record.id)!;
        return <button type="button" key={record.id} style={{ left: `${point.x}%`, top: `${point.y}%` }}
          aria-label={`${index + 1}. ${record.title}`} aria-pressed={record.id === selectedId} title={record.title}
          onClick={() => onSelect(record.id)}>{index + 1}</button>;
      })}
    </div>
  </div>;
}
