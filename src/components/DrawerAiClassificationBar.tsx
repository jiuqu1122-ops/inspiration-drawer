import React from 'react';
import {
  AI_CLASSIFICATION_DIMENSIONS,
  type AiClassificationDimension,
  type AiClassificationGroup,
} from '../features/aiClassification';

type DrawerAiClassificationBarProps = {
  dimension: AiClassificationDimension;
  activeLabel: string;
  total: number;
  groups: AiClassificationGroup[];
  onDimensionChange: (dimension: AiClassificationDimension) => void;
  onLabelChange: (label: string) => void;
};

export const DrawerAiClassificationBar = React.memo(function DrawerAiClassificationBar({
  dimension,
  activeLabel,
  total,
  groups,
  onDimensionChange,
  onLabelChange,
}: DrawerAiClassificationBarProps) {
  return (
    <div
      data-ai-classification-bar="true"
      className="workbench-library-classification"
    >
      <select aria-label="智能分类维度" value={dimension} onChange={event => {
        const option = AI_CLASSIFICATION_DIMENSIONS.find(candidate => candidate.id === event.currentTarget.value);
        if (!option) return;
        onDimensionChange(option.id);
        onLabelChange('all');
      }}>
        {AI_CLASSIFICATION_DIMENSIONS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
      <div className="workbench-library-classification__labels" role="group" aria-label="分类标签">
        <button
          type="button"
          aria-pressed={activeLabel === 'all'}
          onClick={() => onLabelChange('all')}
          className="workbench-control"
        >
          全部 <span>{total}</span>
        </button>
        {groups.map(group => (
          <button
            key={group.label}
            type="button"
            aria-pressed={activeLabel === group.label}
            onClick={() => onLabelChange(group.label)}
            className="workbench-control"
          >
            {group.label} <span>{group.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
});
