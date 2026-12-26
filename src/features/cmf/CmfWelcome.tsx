import { ArrowUpRight, ChevronRight, FolderOpen, ImagePlus, Plus } from 'lucide-react';
import { sceneGroups, sceneSamples } from './cmfSceneCatalog';
import { CmfSceneSwatch } from './CmfSceneSwatch';

const featured = ['interior', 'electronics', 'automotive', 'furniture', 'lighting'].map(id => ({
  group: sceneGroups.find(item => item.id === id)!,
  examples: sceneSamples.filter(sample => sample.scene === id),
}));

export function CmfWelcome({ openScenes, onAdd, onProduct, onOpen, onSelected, disabled }: {
  openScenes: (id: string) => void; onAdd: () => void; onProduct: () => void; onOpen: () => void;
  onSelected?: () => void; disabled: boolean;
}) {
  return <section className="cmf-welcome" aria-label="开始设计">
    <div className="cmf-welcome-inner">
      <div className="cmf-welcome-intro">
        <div className="cmf-welcome-stack" aria-hidden="true">
          {(['brushed', 'wood', 'stone'] as const).map((texture, i) =>
            <span key={texture}><CmfSceneSwatch texture={texture} hex={['#858782','#b7855c','#e3e0d6'][i]}/></span>)}
        </div>
        <h2>从产品图开始</h2>
        <p>拖入图片，标注部件的颜色、材料与表面工艺。</p>
        <div className="cmf-actions">
          <button type="button" disabled={disabled} className="cmf-primary" onClick={onProduct}><ImagePlus/>选择图片</button>
          {onSelected && <button type="button" disabled={disabled} onClick={onSelected}>使用当前选图</button>}
          <button type="button" disabled={disabled} onClick={onOpen}><FolderOpen/>打开已有工程</button>
          <button type="button" disabled={disabled} onClick={onAdd}><Plus/>添加部件</button>
        </div>
      </div>
      <div className="cmf-welcome-gallery">
        <div><h3>场景材质库</h3><button type="button" onClick={() => openScenes('')}>浏览全部 {sceneSamples.length} 款<ChevronRight/></button></div>
        <div className="cmf-welcome-boards">{featured.map(({group,examples}) =>
          <button type="button" key={group.id} onClick={() => openScenes(group.id)}>
            <span className="cmf-welcome-board">{[0,2,4].map(i => {
              const sample = examples[i];
              return <CmfSceneSwatch key={sample.id} texture={sample.texture} hex={sample.hex}/>;
            })}</span>
            <span>{group.name}<ArrowUpRight/></span>
          </button>)}</div>
      </div>
    </div>
  </section>;
}
